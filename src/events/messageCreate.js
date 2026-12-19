import { Events } from 'discord.js';
import { logger } from '../utils/logger.js';
import { getLevelingConfig, getUserLevelData } from '../services/leveling/leveling.js';
import { addXp } from '../services/leveling/xpSystem.js';
import { checkRateLimit } from '../utils/rateLimiter.js';
import { parsePrefixCommand } from '../utils/prefixParser.js';
import { supportsPrefixExecution, executePrefixCommand, resolvePrefixAccessKey } from '../utils/messageAdapter.js';
import { resolveCommandAlias, resolveSubcommandAlias } from '../config/commands/commandAliases.js';
import { getPrefixRestriction } from '../config/commands/prefixRestrictions.js';
import { getGuildConfig } from '../services/config/guildConfig.js';
import { getCommandPrefix, getBotMessage, isBotOwner, isCommandCategoryEnabled, isMaintenanceMode } from '../config/bot.js';
import { enforceAbuseProtection, formatCooldownDuration } from '../utils/abuseProtection.js';
import { createEmbed } from '../utils/embeds.js';
import { isCommandEnabled } from '../services/commandAccessService.js';
import {
  getCountingGameConfig,
  saveCountingGameConfig,
  isValidCountingMessage,
  recordCorrectCount,
} from '../services/countingGameService.js';

const MESSAGE_XP_RATE_LIMIT_ATTEMPTS = 12;
const MESSAGE_XP_RATE_LIMIT_WINDOW_MS = 10000;
const moderationActivity = new Map();
// Defensive signatures for common scam lures and server-abuse promotion.
// This is a maintained detection list, not a guide to carrying out abuse.
const SCAM_NUKER_SIGNATURES = [
  'free nitro generator','discord nitro generator','claim your nitro','nitro gift',
  'token grabber','account stealer','token logger','steal discord token',
  'mass dm tool','server nuker','server raider','raid bot','webhook spammer',
  'destroy server','delete all channels','mass channel delete','mass role delete',
  'ban all members','kick all members','mass ban','mass kick',
  'double your money','crypto giveaway','claim reward','free giveaway link',
  'verify your account to claim','gift inventory','limited nitro drop'
];

// High-severity text and link checks. Patterns are intentionally broad but
// conservative; they do not attempt to classify ordinary discussion.
const HARD_TEXT_PATTERNS = [
  /\\bn[\\W_]*i[\\W_]*g[\\W_]*g[\\W_]*[ae][\\W_]*r?\\b/i,
  /\\b(?:rape|rapist|molest(?:er|ation)?|child\\s*sexual\\s*abuse)\\b/i,
  /\\b(?:porn(?:ography)?|xxx|explicit\\s+sex(?:ual)?|sexual\\s+services)\\b/i
];

function isSuspiciousPhishingLink(content) {
  const urls = content.match(/https?:\\/\\/[^\\s<>]+|(?:discord|nitro|gift|verify|login)[^\\s<>]*\\.(?:com|net|org|app|gg)\\/[^\\s<>]*/gi) || [];
  return urls.some(raw => {
    try {
      const url = new URL(raw.startsWith('http') ? raw : 'https://' + raw);
      const host = url.hostname.toLowerCase();
      return host.includes('xn--') ||
        /^\\d{1,3}(?:\\.\\d{1,3}){3}$/.test(host) ||
        /(?:discord|nitro|steam|roblox|epic)[-_.](?:gift|verify|login|nitro)|(?:gift|verify|login)[-_.](?:discord|nitro|steam|roblox)/i.test(host) ||
        /(?:login|verify|claim|gift|nitro|password|token)/i.test(url.pathname + url.search) && !/(discord\\.com|discordapp\\.com|steampowered\\.com|steamcommunity\\.com|roblox\\.com|epicgames\\.com)$/i.test(host);
    } catch { return true; }
  });
}

export default {
  name: Events.MessageCreate,
  async execute(message, client) {
    try {
      if (message.author.bot || !message.guild) return;

      logger.debug(`Message received from ${message.author.tag}: ${message.content}`);

      const moderationBlocked = await enforceMessageAutoModeration(message, client);
      if (moderationBlocked) return;

      const countingProcessed = await handleCountingGame(message, client);
      if (countingProcessed) {
        return;
      }

      await handlePrefixCommand(message, client);

      await handleLeveling(message, client);
    } catch (error) {
      logger.error('Error in messageCreate event:', error);
    }
  }
};

async function enforceMessageAutoModeration(message, client) {
  try {
    const config = await getGuildConfig(client, message.guild.id);
    const moderation = config?.autoModeration;
    if (!moderation?.enabled || !message.content) return false;
    if (message.member?.permissions?.has('ManageMessages') || message.member?.permissions?.has('Administrator')) return false;
    const content = message.content.toLowerCase();
    let matched = null;
    if (moderation.scamNuker !== false &&
        SCAM_NUKER_SIGNATURES.some(signature => content.includes(signature))) {
      matched = 'scam nuker';
    }
    if (!matched && moderation.hardKeywords === true &&
        (HARD_TEXT_PATTERNS.some(pattern => pattern.test(content)) || isSuspiciousPhishingLink(content))) {
      matched = 'hard keywords';
    }
    const key = `${message.guild.id}:${message.author.id}`;
    const now = Date.now();
    const recent = (moderationActivity.get(key) || []).filter(item => now - item.time < 7000);
    const pingCount = message.mentions.users.size + message.mentions.roles.size + (message.mentions.everyone ? 5 : 0);
    const repeatedText = recent.filter(item => item.content === content).length >= 2;
    const rapidText = recent.length >= 6;
    recent.push({ time: now, content });
    moderationActivity.set(key, recent);
    let reason = matched ? `${matched} keyword` : null;
    if (!reason && moderation.spamPing !== false && pingCount >= 5) reason = 'spam ping';
    if (!reason && moderation.spamText !== false && (repeatedText || rapidText)) reason = 'spam text';
    if (!reason) return false;
    await message.delete().catch(() => {});
    if (config.logChannelId) {
      const logChannel = message.guild.channels.cache.get(config.logChannelId);
      if (logChannel?.isTextBased()) await logChannel.send({ content: `Auto moderation removed a message from <@${message.author.id}> in <#${message.channel.id}>. Reason: **${reason}**.` }).catch(() => {});
    }
    return true;
  } catch (error) {
    logger.error('Auto moderation check failed:', error);
    return false;
  }
}

async function handlePrefixCommand(message, client) {
  try {
    const guildConfig = await getGuildConfig(client, message.guild.id);
    const mode = ['slash','prefix','both'].includes(guildConfig?.commandMode) ? guildConfig.commandMode : 'both';
    if (mode === 'slash') return;
    const prefix = guildConfig?.prefix || getCommandPrefix();
    const parsed = parsePrefixCommand(message.content, prefix);
    
    if (!parsed) {
      return; 
    }

    let { commandName, args } = parsed;
    const musicPrefixShortcut = commandName.toLowerCase();
    const MUSIC_PREFIX_SHORTCUTS = new Set(['leave', 'pause', 'resume', 'skip', 'stop', 'volume']);
    if (MUSIC_PREFIX_SHORTCUTS.has(musicPrefixShortcut)) {
      commandName = 'music';
      args = [musicPrefixShortcut, ...args];
    }

    logger.info(`Prefix command detected: ${commandName}, args: ${args.join(', ')}`);

    const resolvedCommandName = resolveCommandAlias(commandName);
    logger.info(`Resolved command name: ${resolvedCommandName}`);
    const command = client.commands.get(resolvedCommandName);

    if (!command) {
      logger.warn(`Command not found: ${resolvedCommandName}`);
      return; 
    }

    if (isMaintenanceMode() && !isBotOwner(message.author.id)) {
      await message.channel.send({
        embeds: [createEmbed({
          title: 'Maintenance Mode',
          description: getBotMessage('maintenanceMode'),
          color: 'warning',
        })],
      }).catch(() => {});
      return;
    }

    if (!isCommandCategoryEnabled(command.category)) {
      await message.channel.send({
        embeds: [createEmbed({
          title: 'Feature Disabled',
          description: getBotMessage('commandDisabled'),
          color: 'error',
        })],
      }).catch(() => {});
      return;
    }

    const restriction = getPrefixRestriction(command, args, resolveSubcommandAlias);
    if (!supportsPrefixExecution(command) || restriction.blocked) {
      if (restriction.blocked && restriction.reason) {
        const embed = createEmbed({
          title: 'Slash Command Only',
          description: `${restriction.reason}\nUse \`/${resolvedCommandName}\` instead.`,
          color: 'info',
        });
        await message.channel.send({ embeds: [embed] }).catch(() => {});
      }
      return;
    }

    if (!(await isCommandEnabled(client, message.guild.id, resolvePrefixAccessKey(command.data, args), command.category))) {
      const embed = createEmbed({
        title: 'Command Disabled',
        description: 'This command has been disabled for this server.',
        color: 'error',
      });
      await message.channel.send({ embeds: [embed] }).catch(() => {});
      return;
    }

    const mockInteractionForProtection = {
      guildId: message.guild.id,
      user: message.author,
    };
    const abuseProtection = await enforceAbuseProtection(
      mockInteractionForProtection,
      command,
      resolvedCommandName,
    );
    if (!abuseProtection.allowed) {
      const formattedCooldown = formatCooldownDuration(abuseProtection.remainingMs);
      const embed = createEmbed({
        title: 'Command Cooldown',
        description: `This command is on cooldown. Please wait ${formattedCooldown} before trying again.`,
        color: 'error',
      });
      await message.channel.send({ embeds: [embed] }).catch(() => {});
      return;
    }

    logger.info(`Executing prefix command: ${prefix}${commandName} (resolved to ${resolvedCommandName}) by ${message.author.tag}`);
    
    await executePrefixCommand(command, message, args, client, prefix, guildConfig);
  } catch (error) {
    logger.error('Error handling prefix command:', error);
  }
}

async function handleCountingGame(message, client) {
  try {
    const config = await getCountingGameConfig(client, message.guild.id);
    if (!config.enabled || !config.channelId || message.channel.id !== config.channelId) {
      return false;
    }

    const content = message.content.trim();
    const validCount = isValidCountingMessage(content, config);
    // Only the next decimal integer is accepted; consecutive turns by one user are forbidden.
    const invalidAttempt = !validCount || message.author.id === config.lastUserId;

    if (invalidAttempt) {
      // Invalid numbers, random text, and consecutive turns are simply removed.
      // The expected number and previous valid counter remain unchanged.
      await message.delete().catch(() => {});
      return true;
    }

    await recordCorrectCount(client, message.guild.id, message.author.id);
    return true;
  } catch (error) {
    logger.error('Error handling counting game:', error);
    return false;
  }
}

async function handleLeveling(message, client) {
  try {
    const rateLimitKey = `xp-event:${message.guild.id}:${message.author.id}`;
    const canProcess = await checkRateLimit(rateLimitKey, MESSAGE_XP_RATE_LIMIT_ATTEMPTS, MESSAGE_XP_RATE_LIMIT_WINDOW_MS);
    if (!canProcess) {
      return;
    }

    const levelingConfig = await getLevelingConfig(client, message.guild.id);
    
    if (!levelingConfig?.enabled) {
      return;
    }

    if (levelingConfig.ignoredChannels?.includes(message.channel.id)) {
      return;
    }

    if (levelingConfig.ignoredRoles?.length > 0) {
      const member = await message.guild.members.fetch(message.author.id).catch(() => {
        return null;
      });
      if (member && member.roles.cache.some(role => levelingConfig.ignoredRoles.includes(role.id))) {
        return;
      }
    }

    if (levelingConfig.blacklistedUsers?.includes(message.author.id)) {
      return;
    }

    if (!message.content || message.content.trim().length === 0) {
      return;
    }

    const userData = await getUserLevelData(client, message.guild.id, message.author.id);

    const cooldownTime = levelingConfig.xpCooldown || 60;
    const now = Date.now();
    const timeSinceLastMessage = now - (userData.lastMessage || 0);

    if (timeSinceLastMessage < cooldownTime * 1000) {
      return;
    }

    const minXP = levelingConfig.xpRange?.min || levelingConfig.xpPerMessage?.min || 15;
    const maxXP = levelingConfig.xpRange?.max || levelingConfig.xpPerMessage?.max || 25;

    const safeMinXP = Math.max(1, minXP);
    const safeMaxXP = Math.max(safeMinXP, maxXP);

    const xpToGive = Math.floor(Math.random() * (safeMaxXP - safeMinXP + 1)) + safeMinXP;

    let finalXP = xpToGive;
    if (levelingConfig.xpMultiplier && levelingConfig.xpMultiplier > 1) {
      finalXP = Math.floor(finalXP * levelingConfig.xpMultiplier);
    }

    const result = await addXp(client, message.guild, message.member, finalXP);

    if (result?.leveledUp) {
      logger.info(
        `${message.author.tag} leveled up to level ${result.level} in ${message.guild.name}`
      );
    }
  } catch (error) {
    logger.error('Error handling leveling for message:', error);
  }
}