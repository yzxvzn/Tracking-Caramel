require('dotenv').config();

const fs = require('fs');
const path = require('path');
const {
  Client,
  GatewayIntentBits,
  REST,
  Routes,
  SlashCommandBuilder,
  Events,
  ActivityType,
  MessageFlags,
  ContainerBuilder,
  SectionBuilder,
  TextDisplayBuilder,
  SeparatorBuilder,
  SeparatorSpacingSize,
  ThumbnailBuilder,
} = require('discord.js');

const BOT_TOKEN = process.env.BOT_TOKEN?.trim();
const CARAMEL_BOT_ID = (process.env.CARAMEL_BOT_ID || '1544003445818794084').trim();
const WEBSITE_API_URL = (process.env.WEBSITE_API_URL || 'https://caramelproject.pages.dev/api/stats').trim();
const GUILD_ID = process.env.GUILD_ID?.trim() || '';
const ALERT_CHANNEL_ID = process.env.ALERT_CHANNEL_ID?.trim() || '';
const STATUS_CHANNEL_ID = process.env.STATUS_CHANNEL_ID?.trim() || '';
const OWNER_IDS = (process.env.OWNER_IDS || process.env.OWNER_ID || '441346867096453141,1353186583024631908')
  .split(',')
  .map(id => id.trim())
  .filter(Boolean);
const OWNER_MENTIONS = OWNER_IDS.map(id => `<@${id}>`).join(' ');
const CHECK_INTERVAL_MS = Math.max(15000, Number(process.env.CHECK_INTERVAL_MS) || 60000);
const FAILURE_THRESHOLD = Math.max(1, Number(process.env.FAILURE_THRESHOLD) || 2);

if (!BOT_TOKEN) {
  console.error('✕ [TRACKER] BOT_TOKEN is missing in .env');
  process.exit(1);
}

const STATE_FILE = path.join(__dirname, 'state.json');

function loadState() {
  if (!fs.existsSync(STATE_FILE)) {
    return { statusMessageId: null, caramelDownSince: null, websiteDownSince: null };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8') || '{}');
    return {
      statusMessageId: parsed.statusMessageId || null,
      caramelDownSince: parsed.caramelDownSince || null,
      websiteDownSince: parsed.websiteDownSince || null,
    };
  } catch {
    return { statusMessageId: null, caramelDownSince: null, websiteDownSince: null };
  }
}

function saveState(state) {
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf8');
  } catch (err) {
    console.warn('▲ [TRACKER] Failed to save state.json:', err.message);
  }
}

const state = loadState();
let caramelFailStreak = 0;
let websiteFailStreak = 0;
let lastReport = null;

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildPresences,
  ],
});

function formatDuration(ms) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(totalSec / 86400);
  const h = Math.floor((totalSec % 86400) / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const parts = [];
  if (d) parts.push(`${d}d`);
  if (h) parts.push(`${h}h`);
  if (m) parts.push(`${m}m`);
  if (s || !parts.length) parts.push(`${s}s`);
  return parts.join(' ');
}

function buildV2Card({ title, subtitle, lines, footer, thumbnailUrl = null, mentionText = '' }) {
  const container = new ContainerBuilder();
  const headerText = `## ${title}${subtitle ? `\n${subtitle}` : ''}`;

  if (thumbnailUrl) {
    container.addSectionComponents(
      new SectionBuilder()
        .addTextDisplayComponents(new TextDisplayBuilder().setContent(headerText))
        .setThumbnailAccessory(new ThumbnailBuilder().setURL(thumbnailUrl))
    );
  } else {
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(headerText));
  }

  container.addSeparatorComponents(
    new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
  );

  container.addTextDisplayComponents(
    new TextDisplayBuilder().setContent(lines.join('\n'))
  );

  if (footer) {
    container.addSeparatorComponents(
      new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
    );
    container.addTextDisplayComponents(
      new TextDisplayBuilder().setContent(`-# ${footer}`)
    );
  }

  const components = [];
  if (mentionText) {
    components.push(new TextDisplayBuilder().setContent(mentionText));
  }
  components.push(container);

  return {
    components,
    flags: MessageFlags.IsComponentsV2,
  };
}

async function checkCaramelBot() {
  let presenceStatus = 'offline';
  let foundInGuild = false;

  for (const guild of client.guilds.cache.values()) {
    let member = guild.members.cache.get(CARAMEL_BOT_ID);
    if (!member) {
      member = await guild.members.fetch({ user: CARAMEL_BOT_ID, withPresences: true }).catch(() => null);
    }
    if (member) {
      foundInGuild = true;
      presenceStatus = member.presence?.status || 'offline';
      if (presenceStatus !== 'offline') break;
    }
  }

  const online = foundInGuild && presenceStatus !== 'offline';
  return { online, presenceStatus, foundInGuild };
}

async function checkWebsiteApi() {
  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const res = await fetch(WEBSITE_API_URL, {
      cache: 'no-store',
      signal: controller.signal,
    });
    const latencyMs = Date.now() - startedAt;
    if (!res.ok) {
      return { online: false, latencyMs, httpStatus: res.status, reason: `HTTP ${res.status}` };
    }
    const data = await res.json().catch(() => null);
    const isLive = data && data.status === 'online';
    return {
      online: Boolean(isLive),
      latencyMs,
      httpStatus: res.status,
      servers: data?.stats?.servers ?? null,
      users: data?.stats?.users ?? null,
      reason: isLive ? 'LIVE' : 'Fallback / Offline',
    };
  } catch (err) {
    return {
      online: false,
      latencyMs: Date.now() - startedAt,
      httpStatus: 0,
      reason: err?.name === 'AbortError' ? 'Timeout (10s)' : (err?.message || 'Fetch Failed'),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function sendAlert(payload) {
  if (!ALERT_CHANNEL_ID) return;
  try {
    const channel = client.channels.cache.get(ALERT_CHANNEL_ID)
      || await client.channels.fetch(ALERT_CHANNEL_ID).catch(() => null);
    if (channel?.isTextBased?.()) {
      await channel.send(payload);
    }
  } catch (err) {
    console.warn('▲ [TRACKER] Failed to send alert:', err.message);
  }
}

async function updateStatusBoard(report) {
  if (!STATUS_CHANNEL_ID) return;
  try {
    const channel = client.channels.cache.get(STATUS_CHANNEL_ID)
      || await client.channels.fetch(STATUS_CHANNEL_ID).catch(() => null);
    if (!channel?.isTextBased?.()) return;

    const nowTs = Math.floor(Date.now() / 1000);
    const caramelIcon = report.caramel.online ? '●' : '○';
    const webIcon = report.website.online ? '●' : '○';
    const overall = report.caramel.online && report.website.online ? '✓ ALL SYSTEMS OPERATIONAL' : '▲ DEGRADED PERFORMANCE';

    const payload = buildV2Card({
      title: '◈ CARAMEL INFRASTRUCTURE STATUS',
      subtitle: `${overall} · Last checked <t:${nowTs}:R>`,
      thumbnailUrl: client.user?.displayAvatarURL({ size: 256 }) || null,
      lines: [
        `${caramelIcon} **Caramel Bot:** ${report.caramel.online ? `Online (\`${report.caramel.presenceStatus}\`)` : 'Offline'}`,
        `${webIcon} **Website & Tunnel:** ${report.website.online ? `Live (\`${report.website.latencyMs}ms\`)` : `Offline (${report.website.reason})`}`,
        ...(report.website.servers !== null ? [`▸ **Active Reach:** ${Number(report.website.servers).toLocaleString()} servers · ${Number(report.website.users || 0).toLocaleString()} users`] : []),
        `◷ **Tracker Uptime:** ${formatDuration(process.uptime() * 1000)}`,
      ],
      footer: `Auto-refresh every ${Math.round(CHECK_INTERVAL_MS / 1000)}s · Tracking Watchdog`,
    });

    if (state.statusMessageId) {
      const existing = await channel.messages.fetch(state.statusMessageId).catch(() => null);
      if (existing) {
        await existing.edit(payload);
        return;
      }
    }

    const sent = await channel.send(payload);
    state.statusMessageId = sent.id;
    saveState(state);
  } catch (err) {
    console.warn('▲ [TRACKER] Failed to update status board:', err.message);
  }
}

async function runHealthCheck() {
  const [caramel, website] = await Promise.all([checkCaramelBot(), checkWebsiteApi()]);
  const report = { caramel, website, checkedAt: Date.now() };
  lastReport = report;

  // Caramel Bot state transitions
  if (!caramel.online) {
    caramelFailStreak += 1;
    if (caramelFailStreak === FAILURE_THRESHOLD && !state.caramelDownSince) {
      state.caramelDownSince = Date.now();
      saveState(state);
      await sendAlert(buildV2Card({
        mentionText: OWNER_MENTIONS,
        title: '✕ INFRASTRUCTURE ALERT | CARAMEL OFFLINE',
        subtitle: 'Caramel Bot failed consecutive health checks.',
        lines: [
          `○ **Target:** <@${CARAMEL_BOT_ID}> (\`${CARAMEL_BOT_ID}\`)`,
          `▲ **Detected:** <t:${Math.floor(state.caramelDownSince / 1000)}:F>`,
          `◈ **Website API:** ${website.online ? `Online (${website.latencyMs}ms)` : `Offline (${website.reason})`}`,
        ],
        footer: 'Caramel Tracking Watchdog',
      }));
    }
  } else {
    if (state.caramelDownSince) {
      const downtimeMs = Date.now() - state.caramelDownSince;
      state.caramelDownSince = null;
      saveState(state);
      await sendAlert(buildV2Card({
        title: '✓ RECOVERY | CARAMEL BACK ONLINE',
        subtitle: 'Caramel Bot has reconnected to Discord.',
        lines: [
          `● **Target:** <@${CARAMEL_BOT_ID}> (\`${caramel.presenceStatus}\`)`,
          `◷ **Total Downtime:** ${formatDuration(downtimeMs)}`,
          `◈ **Recovered:** <t:${Math.floor(Date.now() / 1000)}:R>`,
        ],
        footer: 'Caramel Tracking Watchdog',
      }));
    }
    caramelFailStreak = 0;
  }

  // Website & Tunnel state transitions
  if (!website.online) {
    websiteFailStreak += 1;
    if (websiteFailStreak === FAILURE_THRESHOLD && !state.websiteDownSince) {
      state.websiteDownSince = Date.now();
      saveState(state);
      await sendAlert(buildV2Card({
        mentionText: OWNER_MENTIONS,
        title: '✕ INFRASTRUCTURE ALERT | WEBSITE / TUNNEL DOWN',
        subtitle: 'Website API is unreachable or serving fallback.',
        lines: [
          `○ **Endpoint:** \`${WEBSITE_API_URL}\``,
          `▲ **Reason:** ${website.reason}`,
          `◷ **Detected:** <t:${Math.floor(state.websiteDownSince / 1000)}:F>`,
        ],
        footer: 'Caramel Tracking Watchdog',
      }));
    }
  } else {
    if (state.websiteDownSince) {
      const downtimeMs = Date.now() - state.websiteDownSince;
      state.websiteDownSince = null;
      saveState(state);
      await sendAlert(buildV2Card({
        title: '✓ RECOVERY | WEBSITE / TUNNEL ONLINE',
        subtitle: 'Live backend synchronization is operational again.',
        lines: [
          `● **Endpoint:** \`${WEBSITE_API_URL}\``,
          `◉ **Latency:** \`${website.latencyMs}ms\``,
          `◷ **Total Downtime:** ${formatDuration(downtimeMs)}`,
        ],
        footer: 'Caramel Tracking Watchdog',
      }));
    }
    websiteFailStreak = 0;
  }

  await updateStatusBoard(report);
  return report;
}

const commands = [
  new SlashCommandBuilder().setName('status').setDescription('View live status of Caramel Bot and Website infrastructure'),
  new SlashCommandBuilder().setName('check').setDescription('Run an immediate infrastructure health check'),
  new SlashCommandBuilder().setName('ping').setDescription('Check Tracking Watchdog latency and system health'),
].map(c => c.toJSON());

client.once(Events.ClientReady, async readyClient => {
  console.log(`✓ [TRACKER] Logged in as ${readyClient.user.tag}`);
  readyClient.user.setPresence({
    status: 'online',
    activities: [{ name: 'Caramel Infrastructure', type: ActivityType.Watching }],
  });

  try {
    const rest = new REST({ version: '10' }).setToken(BOT_TOKEN);
    if (GUILD_ID) {
      await rest.put(Routes.applicationGuildCommands(readyClient.user.id, GUILD_ID), { body: commands });
    } else {
      await rest.put(Routes.applicationCommands(readyClient.user.id), { body: commands });
    }
    console.log('✓ [TRACKER] Slash commands registered.');
  } catch (err) {
    console.warn('▲ [TRACKER] Command registration warning:', err.message);
  }

  await runHealthCheck();
  setInterval(() => {
    runHealthCheck().catch(err => console.error('✕ [TRACKER] Health check error:', err.message));
  }, CHECK_INTERVAL_MS).unref?.();
});

client.on(Events.InteractionCreate, async interaction => {
  if (!interaction.isChatInputCommand()) return;

  if (interaction.commandName === 'ping') {
    const wsPing = Math.max(0, Math.round(client.ws.ping));
    const web = await checkWebsiteApi();
    const memMb = (process.memoryUsage().rss / 1024 / 1024).toFixed(1);
    const payload = buildV2Card({
      title: '◉ TRACKER TELEMETRY',
      thumbnailUrl: client.user?.displayAvatarURL({ size: 256 }) || null,
      lines: [
        `▸ **WebSocket:** \`${wsPing}ms\``,
        `▸ **Website API:** ${web.online ? `\`${web.latencyMs}ms\`` : `Offline (${web.reason})`}`,
        `◷ **Uptime:** ${formatDuration(process.uptime() * 1000)}`,
        `◈ **Memory:** \`${memMb} MB\``,
      ],
      footer: 'Caramel Tracking Watchdog',
    });
    payload.flags |= MessageFlags.Ephemeral;
    return interaction.reply(payload).catch(() => {});
  }

  if (interaction.commandName === 'status' || interaction.commandName === 'check') {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral }).catch(() => {});
    const report = interaction.commandName === 'check' || !lastReport
      ? await runHealthCheck()
      : lastReport;

    const caramelIcon = report.caramel.online ? '●' : '○';
    const webIcon = report.website.online ? '●' : '○';
    const overall = report.caramel.online && report.website.online ? '✓ ALL SYSTEMS OPERATIONAL' : '▲ DEGRADED PERFORMANCE';

    const payload = buildV2Card({
      title: '◈ CARAMEL INFRASTRUCTURE STATUS',
      subtitle: `${overall} · Checked <t:${Math.floor(report.checkedAt / 1000)}:R>`,
      thumbnailUrl: client.user?.displayAvatarURL({ size: 256 }) || null,
      lines: [
        `${caramelIcon} **Caramel Bot:** ${report.caramel.online ? `Online (\`${report.caramel.presenceStatus}\`)` : 'Offline'}`,
        `${webIcon} **Website & Tunnel:** ${report.website.online ? `Live (\`${report.website.latencyMs}ms\`)` : `Offline (${report.website.reason})`}`,
        ...(report.website.servers !== null ? [`▸ **Active Reach:** ${Number(report.website.servers).toLocaleString()} servers · ${Number(report.website.users || 0).toLocaleString()} users`] : []),
        `◷ **Tracker Uptime:** ${formatDuration(process.uptime() * 1000)}`,
      ],
      footer: 'Caramel Tracking Watchdog',
    });
    return interaction.editReply(payload).catch(() => {});
  }
});

client.login(BOT_TOKEN).catch(err => {
  console.error('✕ [TRACKER] Login failed:', err.message);
  process.exit(1);
});
