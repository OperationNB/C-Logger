const {
  Client,
  GatewayIntentBits,
  Partials,
  EmbedBuilder,
  AuditLogEvent,
  PermissionFlagsBits,
  ChannelType,
} = require("discord.js");
const { Pool } = require("pg");

// ─── DATABASE ────────────────────────────────────────────────────────────────

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS guild_configs (
      guild_id       TEXT PRIMARY KEY,
      msg_channel_id TEXT,
      ban_channel_id TEXT,
      edit_channel_id TEXT,
      role_channel_id TEXT,
      mem_channel_id TEXT,
      misc_channel_id TEXT
    )
  `);
}

async function getConfig(guildId) {
  const { rows } = await pool.query(
    "SELECT * FROM guild_configs WHERE guild_id = $1",
    [guildId]
  );
  return rows[0] ?? null;
}

async function setChannel(guildId, col, channelId) {
  await pool.query(
    `INSERT INTO guild_configs (guild_id, ${col})
     VALUES ($1, $2)
     ON CONFLICT (guild_id) DO UPDATE SET ${col} = $2`,
    [guildId, channelId]
  );
}

// ─── EMBED HELPERS ───────────────────────────────────────────────────────────

const Colors = {
  red: 0xe74c3c,
  orange: 0xe67e22,
  blue: 0x3498db,
  purple: 0x9b59b6,
  green: 0x2ecc71,
  yellow: 0xf1c40f,
  gray: 0x95a5a6,
};

function embed(title, color, fields, footer) {
  const e = new EmbedBuilder()
    .setTitle(title)
    .setColor(color)
    .setTimestamp()
    .addFields(fields);
  if (footer) e.setFooter({ text: footer });
  return e;
}

function cut(str, max = 1024) {
  if (!str) return "*None*";
  return str.length <= max ? str : str.slice(0, max - 3) + "...";
}

function user(id, tag) {
  return tag ? `<@${id}> (${tag})` : `<@${id}>`;
}

function ch(id) { return `<#${id}>`; }
function role(id) { return `<@&${id}>`; }

function permDiff(oldBit, newBit) {
  const perms = {
    Administrator: 8n, "Manage Guild": 32n, "Manage Channels": 16n,
    "Manage Roles": 268435456n, "Manage Messages": 8192n,
    "Kick Members": 2n, "Ban Members": 4n, "Mention Everyone": 131072n,
    "Mute Members": 4194304n, "Move Members": 16777216n,
    "View Audit Log": 128n, "Send Messages": 2048n,
    "Embed Links": 16384n, "Attach Files": 32768n,
    "Read Message History": 65536n,
  };
  const gained = [], lost = [];
  for (const [name, bit] of Object.entries(perms)) {
    const had = (oldBit & bit) === bit;
    const has = (newBit & bit) === bit;
    if (!had && has) gained.push(name);
    if (had && !has) lost.push(name);
  }
  const parts = [];
  if (gained.length) parts.push(`**+** ${gained.join(", ")}`);
  if (lost.length) parts.push(`**-** ${lost.join(", ")}`);
  return parts.join("\n") || null;
}

function channelTypeLabel(type) {
  return {
    [ChannelType.GuildText]: "Text",
    [ChannelType.GuildVoice]: "Voice",
    [ChannelType.GuildCategory]: "Category",
    [ChannelType.GuildAnnouncement]: "Announcement",
    [ChannelType.GuildStageVoice]: "Stage",
    [ChannelType.GuildForum]: "Forum",
    [ChannelType.GuildMedia]: "Media",
  }[type] ?? "Unknown";
}

async function send(client, channelId, emb) {
  if (!channelId) return;
  try {
    const c = await client.channels.fetch(channelId);
    if (c && c.isTextBased() && "send" in c) await c.send({ embeds: [emb] });
  } catch (_) {}
}

async function getAuditMod(guild, type, targetId) {
  try {
    const logs = await guild.fetchAuditLogs({ type, limit: 1 });
    const entry = logs.entries.first();
    if (entry && (!targetId || entry.target?.id === targetId)) {
      return user(entry.executor?.id ?? "", entry.executor?.tag);
    }
  } catch (_) {}
  return "*Unknown*";
}

// ─── COMMANDS ────────────────────────────────────────────────────────────────

const PREFIX = ";";

const LOG_CMDS = {
  setlogmsg:  { col: "msg_channel_id",  label: "Message Logs",          desc: "Message deletions" },
  setlogban:  { col: "ban_channel_id",  label: "Moderation Logs",       desc: "Kicks, bans, and timeouts" },
  setlogedit: { col: "edit_channel_id", label: "Channel/Perm Logs",     desc: "Channel edits, creation, deletion & permission changes" },
  setlogrole: { col: "role_channel_id", label: "Role Logs",             desc: "Role creation, deletion & permission edits" },
  setlogmem:  { col: "mem_channel_id",  label: "Member Logs",           desc: "Member role & nickname changes" },
  setlogmisc: { col: "misc_channel_id", label: "Misc Logs",             desc: "Member join/leave, invites, server updates" },
};

async function handleMessage(message) {
  if (message.author.bot || !message.content.startsWith(PREFIX)) return;

  const [cmd, ...args] = message.content.slice(PREFIX.length).trim().split(/\s+/);
  const command = cmd?.toLowerCase();

  if (command === "help") {
    const fields = [
      { name: "`;help`", value: "Show this help message" },
      { name: "`;logstatus`", value: "Show current log channel configuration" },
      ...Object.entries(LOG_CMDS).map(([c, { label, desc }]) => ({
        name: `\`;${c} #channel\``,
        value: `Set **${label}** — ${desc}`,
      })),
    ];
    const e = new EmbedBuilder()
      .setTitle("C-Logger — Commands")
      .setColor(Colors.blue)
      .setDescription("Set individual log channels per category. Requires **Manage Guild** to configure.")
      .addFields(fields)
      .setFooter({ text: `Prefix: ${PREFIX}` })
      .setTimestamp();
    return message.reply({ embeds: [e] });
  }

  if (command === "logstatus") {
    if (!message.guild) return;
    const config = await getConfig(message.guild.id);
    const v = (id) => id ? ch(id) : "*Not set*";
    const e = new EmbedBuilder()
      .setTitle("C-Logger — Current Configuration")
      .setColor(Colors.blue)
      .addFields([
        { name: "Message Deletions", value: v(config?.msg_channel_id), inline: true },
        { name: "Moderation",        value: v(config?.ban_channel_id), inline: true },
        { name: "Channel/Perms",     value: v(config?.edit_channel_id), inline: true },
        { name: "Roles",             value: v(config?.role_channel_id), inline: true },
        { name: "Members",           value: v(config?.mem_channel_id), inline: true },
        { name: "Misc",              value: v(config?.misc_channel_id), inline: true },
      ])
      .setTimestamp();
    return message.reply({ embeds: [e] });
  }

  if (command in LOG_CMDS) {
    if (!message.guild) return;
    if (!message.member?.permissions.has(PermissionFlagsBits.ManageGuild)) {
      return message.reply({ embeds: [embed("Permission Denied", Colors.red, [
        { name: "Error", value: "You need **Manage Guild** permission to use this command." }
      ])] });
    }
    const mentioned = message.mentions.channels.first();
    if (!mentioned) {
      return message.reply({ embeds: [embed("Invalid Usage", Colors.orange, [
        { name: "Usage", value: `\`;${command} #channel\`` }
      ])] });
    }
    const { col, label, desc } = LOG_CMDS[command];
    await setChannel(message.guild.id, col, mentioned.id);
    return message.reply({ embeds: [embed(`${label} Updated`, Colors.green, [
      { name: "Channel",  value: ch(mentioned.id), inline: true },
      { name: "Category", value: desc,             inline: true },
    ], `Set by ${message.author.tag}`)] });
  }
}

// ─── EVENTS ──────────────────────────────────────────────────────────────────

function registerEvents(client) {

  // Message delete
  client.on("messageDelete", async (message) => {
    if (!message.guildId || message.author?.bot) return;
    const config = await getConfig(message.guildId);
    if (!config?.msg_channel_id) return;

    const content = message.content ? cut(message.content) : "*Content unavailable (not cached)*";
    const e = embed("Message Deleted", Colors.red, [
      { name: "Author",  value: message.author ? user(message.author.id, message.author.tag) : "*Unknown*", inline: true },
      { name: "Channel", value: ch(message.channelId), inline: true },
      { name: "Content", value: content },
    ], message.id ? `Message ID: ${message.id}` : undefined);

    if (message.attachments?.size > 0) {
      const list = message.attachments.map((a) => `[${a.name}](${a.url})`).join("\n");
      e.addFields({ name: "Attachments", value: cut(list) });
    }
    await send(client, config.msg_channel_id, e);
  });

  // Ban add
  client.on("guildBanAdd", async (ban) => {
    const config = await getConfig(ban.guild.id);
    if (!config?.ban_channel_id) return;
    const mod = await getAuditMod(ban.guild, AuditLogEvent.MemberBanAdd, ban.user.id);
    const reason = ban.reason ?? "*No reason provided*";
    await send(client, config.ban_channel_id, embed("Member Banned", Colors.red, [
      { name: "User",      value: user(ban.user.id, ban.user.tag), inline: true },
      { name: "Moderator", value: mod,    inline: true },
      { name: "Reason",    value: cut(reason) },
    ], `User ID: ${ban.user.id}`));
  });

  // Ban remove
  client.on("guildBanRemove", async (ban) => {
    const config = await getConfig(ban.guild.id);
    if (!config?.ban_channel_id) return;
    const mod = await getAuditMod(ban.guild, AuditLogEvent.MemberBanRemove, ban.user.id);
    await send(client, config.ban_channel_id, embed("Member Unbanned", Colors.green, [
      { name: "User",      value: user(ban.user.id, ban.user.tag), inline: true },
      { name: "Moderator", value: mod, inline: true },
    ], `User ID: ${ban.user.id}`));
  });

  // Member update — timeout, roles, nickname
  client.on("guildMemberUpdate", async (oldMember, newMember) => {
    const config = await getConfig(newMember.guild.id);
    const now = new Date();

    // Timeout
    const wasTimedOut = oldMember.communicationDisabledUntil && oldMember.communicationDisabledUntil > now;
    const isTimedOut  = newMember.communicationDisabledUntil && newMember.communicationDisabledUntil > now;

    if (wasTimedOut !== isTimedOut && config?.ban_channel_id) {
      const mod = await getAuditMod(newMember.guild, AuditLogEvent.MemberUpdate, newMember.id);
      if (isTimedOut) {
        const until = `<t:${Math.floor(newMember.communicationDisabledUntil.getTime() / 1000)}:F>`;
        await send(client, config.ban_channel_id, embed("Member Timed Out", Colors.orange, [
          { name: "Member",    value: user(newMember.id, newMember.user.tag), inline: true },
          { name: "Moderator", value: mod,   inline: true },
          { name: "Until",     value: until },
        ], `User ID: ${newMember.id}`));
      } else {
        await send(client, config.ban_channel_id, embed("Timeout Removed", Colors.green, [
          { name: "Member",    value: user(newMember.id, newMember.user.tag), inline: true },
          { name: "Moderator", value: mod, inline: true },
        ], `User ID: ${newMember.id}`));
      }
    }

    // Role changes
    if (config?.mem_channel_id) {
      const oldRoles = oldMember.roles?.cache ?? new Map();
      const newRoles = newMember.roles.cache;
      const added   = newRoles.filter((r) => !oldRoles.has(r.id));
      const removed = oldRoles.filter((r) => !newRoles.has(r.id));

      if (added.size > 0 || removed.size > 0) {
        const fields = [{ name: "Member", value: user(newMember.id, newMember.user.tag) }];
        if (added.size)   fields.push({ name: "Roles Added",   value: added.map((r) => role(r.id)).join(", ") });
        if (removed.size) fields.push({ name: "Roles Removed", value: removed.map((r) => role(r.id)).join(", ") });
        await send(client, config.mem_channel_id, embed("Member Roles Updated", Colors.blue, fields, `User ID: ${newMember.id}`));
      }

      // Nickname
      if (oldMember.nickname !== newMember.nickname) {
        await send(client, config.mem_channel_id, embed("Nickname Changed", Colors.purple, [
          { name: "Member", value: user(newMember.id, newMember.user.tag) },
          { name: "Before", value: oldMember.nickname ?? "*None*", inline: true },
          { name: "After",  value: newMember.nickname ?? "*None*", inline: true },
        ], `User ID: ${newMember.id}`));
      }
    }
  });

  // Member join
  client.on("guildMemberAdd", async (member) => {
    const config = await getConfig(member.guild.id);
    if (!config?.misc_channel_id) return;
    const created = `<t:${Math.floor(member.user.createdTimestamp / 1000)}:R>`;
    await send(client, config.misc_channel_id, embed("Member Joined", Colors.green, [
      { name: "Member",          value: user(member.id, member.user.tag), inline: true },
      { name: "Account Created", value: created, inline: true },
    ], `User ID: ${member.id}`));
  });

  // Member leave
  client.on("guildMemberRemove", async (member) => {
    const config = await getConfig(member.guild.id);
    if (!config?.misc_channel_id) return;
    const roles = member.roles?.cache
      ?.filter((r) => r.id !== member.guild.id)
      .map((r) => role(r.id)).join(", ") || "*None*";
    await send(client, config.misc_channel_id, embed("Member Left", Colors.gray, [
      { name: "Member", value: user(member.id, member.user?.tag), inline: true },
      { name: "Roles",  value: cut(roles) },
    ], `User ID: ${member.id}`));
  });

  // Role create
  client.on("roleCreate", async (r) => {
    const config = await getConfig(r.guild.id);
    if (!config?.role_channel_id) return;
    const creator = await getAuditMod(r.guild, AuditLogEvent.RoleCreate);
    await send(client, config.role_channel_id, embed("Role Created", Colors.green, [
      { name: "Role",        value: role(r.id),        inline: true },
      { name: "Name",        value: r.name,            inline: true },
      { name: "Created By",  value: creator,           inline: true },
      { name: "Color",       value: r.hexColor,        inline: true },
      { name: "Mentionable", value: r.mentionable ? "Yes" : "No", inline: true },
      { name: "Hoisted",     value: r.hoist ? "Yes" : "No",       inline: true },
    ], `Role ID: ${r.id}`));
  });

  // Role delete
  client.on("roleDelete", async (r) => {
    const config = await getConfig(r.guild.id);
    if (!config?.role_channel_id) return;
    const deletedBy = await getAuditMod(r.guild, AuditLogEvent.RoleDelete);
    await send(client, config.role_channel_id, embed("Role Deleted", Colors.red, [
      { name: "Name",       value: r.name ?? "*Unknown*", inline: true },
      { name: "Deleted By", value: deletedBy,             inline: true },
    ], `Role ID: ${r.id}`));
  });

  // Role update
  client.on("roleUpdate", async (oldRole, newRole) => {
    const config = await getConfig(newRole.guild.id);
    if (!config?.role_channel_id) return;

    const fields = [{ name: "Role", value: role(newRole.id), inline: true }];
    if (oldRole.name !== newRole.name)
      fields.push({ name: "Name", value: `${oldRole.name} → ${newRole.name}` });
    if (oldRole.hexColor !== newRole.hexColor)
      fields.push({ name: "Color", value: `${oldRole.hexColor} → ${newRole.hexColor}`, inline: true });
    if (oldRole.hoist !== newRole.hoist)
      fields.push({ name: "Hoisted", value: `${oldRole.hoist} → ${newRole.hoist}`, inline: true });
    if (oldRole.mentionable !== newRole.mentionable)
      fields.push({ name: "Mentionable", value: `${oldRole.mentionable} → ${newRole.mentionable}`, inline: true });

    const diff = permDiff(oldRole.permissions.bitfield, newRole.permissions.bitfield);
    if (diff) fields.push({ name: "Permission Changes", value: diff });

    if (fields.length <= 1) return;
    await send(client, config.role_channel_id, embed("Role Updated", Colors.orange, fields, `Role ID: ${newRole.id}`));
  });

  // Channel create
  client.on("channelCreate", async (channel) => {
    if (!channel.guild) return;
    const config = await getConfig(channel.guild.id);
    if (!config?.edit_channel_id) return;
    const creator = await getAuditMod(channel.guild, AuditLogEvent.ChannelCreate);
    await send(client, config.edit_channel_id, embed("Channel Created", Colors.green, [
      { name: "Name",     value: channel.name,                          inline: true },
      { name: "Type",     value: channelTypeLabel(channel.type),        inline: true },
      { name: "Created By", value: creator,                            inline: true },
      { name: "Category", value: channel.parent?.name ?? "*None*",     inline: true },
    ], `Channel ID: ${channel.id}`));
  });

  // Channel delete
  client.on("channelDelete", async (channel) => {
    if (!("guild" in channel) || !channel.guild) return;
    const config = await getConfig(channel.guild.id);
    if (!config?.edit_channel_id) return;
    const deletedBy = await getAuditMod(channel.guild, AuditLogEvent.ChannelDelete);
    await send(client, config.edit_channel_id, embed("Channel Deleted", Colors.red, [
      { name: "Name",       value: channel.name,                    inline: true },
      { name: "Type",       value: channelTypeLabel(channel.type),  inline: true },
      { name: "Deleted By", value: deletedBy,                       inline: true },
    ], `Channel ID: ${channel.id}`));
  });

  // Channel update
  client.on("channelUpdate", async (oldCh, newCh) => {
    if (!("guild" in newCh) || !newCh.guild) return;
    const config = await getConfig(newCh.guild.id);
    if (!config?.edit_channel_id) return;

    const fields = [{ name: "Channel", value: ch(newCh.id), inline: true }];
    if ("name" in oldCh && "name" in newCh && oldCh.name !== newCh.name)
      fields.push({ name: "Name", value: `${oldCh.name} → ${newCh.name}` });
    if ("topic" in oldCh && "topic" in newCh && oldCh.topic !== newCh.topic)
      fields.push({ name: "Topic", value: `**Before:** ${cut(oldCh.topic ?? "*None*", 400)}\n**After:** ${cut(newCh.topic ?? "*None*", 400)}` });
    if ("nsfw" in oldCh && "nsfw" in newCh && oldCh.nsfw !== newCh.nsfw)
      fields.push({ name: "NSFW", value: `${oldCh.nsfw} → ${newCh.nsfw}`, inline: true });
    if ("rateLimitPerUser" in oldCh && "rateLimitPerUser" in newCh && oldCh.rateLimitPerUser !== newCh.rateLimitPerUser)
      fields.push({ name: "Slowmode", value: `${oldCh.rateLimitPerUser}s → ${newCh.rateLimitPerUser}s`, inline: true });
    if ("parentId" in oldCh && "parentId" in newCh && oldCh.parentId !== newCh.parentId)
      fields.push({ name: "Category", value: `${oldCh.parent?.name ?? "*None*"} → ${newCh.parent?.name ?? "*None*"}` });

    if (fields.length <= 1) return;
    await send(client, config.edit_channel_id, embed("Channel Updated", Colors.orange, fields, `Channel ID: ${newCh.id}`));
  });

  // Invite create
  client.on("inviteCreate", async (invite) => {
    if (!invite.guild) return;
    const config = await getConfig(invite.guild.id);
    if (!config?.misc_channel_id) return;
    await send(client, config.misc_channel_id, embed("Invite Created", Colors.blue, [
      { name: "Code",       value: `\`${invite.code}\``,                                           inline: true },
      { name: "Created By", value: invite.inviter ? user(invite.inviter.id, invite.inviter.tag) : "*Unknown*", inline: true },
      { name: "Channel",    value: invite.channel ? ch(invite.channel.id) : "*Unknown*",           inline: true },
      { name: "Max Uses",   value: invite.maxUses ? `${invite.maxUses}` : "Unlimited",             inline: true },
      { name: "Expires",    value: invite.expiresAt ? `<t:${Math.floor(invite.expiresAt.getTime() / 1000)}:R>` : "Never", inline: true },
    ]));
  });

  // Server update
  client.on("guildUpdate", async (oldGuild, newGuild) => {
    const config = await getConfig(newGuild.id);
    if (!config?.misc_channel_id) return;
    const fields = [];
    if (oldGuild.name !== newGuild.name)
      fields.push({ name: "Name", value: `${oldGuild.name} → ${newGuild.name}` });
    if (oldGuild.verificationLevel !== newGuild.verificationLevel)
      fields.push({ name: "Verification Level", value: `${oldGuild.verificationLevel} → ${newGuild.verificationLevel}`, inline: true });
    if (oldGuild.explicitContentFilter !== newGuild.explicitContentFilter)
      fields.push({ name: "Content Filter", value: `${oldGuild.explicitContentFilter} → ${newGuild.explicitContentFilter}`, inline: true });
    if (!fields.length) return;
    await send(client, config.misc_channel_id, embed("Server Updated", Colors.yellow, fields, `Guild ID: ${newGuild.id}`));
  });
}

// ─── STARTUP ─────────────────────────────────────────────────────────────────

async function main() {
  await initDb();
  console.log("[DB] guild_configs table ready");

  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
      GatewayIntentBits.GuildMembers,
      GatewayIntentBits.GuildModeration,
      GatewayIntentBits.GuildInvites,
    ],
    partials: [Partials.Message, Partials.Channel, Partials.GuildMember],
  });

  client.once("clientReady", (c) => {
    console.log(`[Bot] Logged in as ${c.user.tag} — ${c.guilds.cache.size} guild(s)`);
  });

  client.on("messageCreate", async (message) => {
    try { await handleMessage(message); } catch (err) { console.error("[Command error]", err); }
  });

  registerEvents(client);
  client.on("error", (err) => console.error("[Discord error]", err));

  await client.login(process.env.DISCORD_TOKEN);
}

main().catch((err) => { console.error(err); process.exit(1); });
