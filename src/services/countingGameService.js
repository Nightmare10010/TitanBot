import { logger } from '../utils/logger.js';

const COUNTING_GAME_KEY_PREFIX = 'countingGame:';

const DEFAULT_COUNTING_GAME = {
  enabled: false,
  channelId: null,
  nextNumber: 1,
  lastUserId: null,
  currentStreak: 0,
  bestStreak: 0,
  leaderboard: {},
};
ormalizeCountingGame(state) {
  const normalized = {
    ...DEFAULT_COUNTING_GAME,
    ...(state || {}),
  };

  normalized.leaderboard = normalized.leaderboard && typeof normalized.leaderboard === 'object'
    ? { ...normalized.leaderboard }
    : {};

  return normalized;
}

function getStorageKey(guildId) {
  return `${COUNTING_GAME_KEY_PREFIX}${guildId}`;
}

export async function getCountingGameConfig(client, guildId) {
  try {
    const rawState = await client.db.get(getStorageKey(guildId));
    return normalizeCountingGame(rawState);
  } catch (error) {
    logger.error('Failed to load counting game config:', { guildId, error });
    return normalizeCountingGame();
  }
}

export async function saveCountingGameConfig(client, guildId, state) {
  const normalized = normalizeCountingGame(state);
  await client.db.set(getStorageKey(guildId), normalized);
  return normalized;
}

export async function disableCountingGame(client, guildId) {
  const config = await getCountingGameConfig(client, guildId);
  return saveCountingGameConfig(client, guildId, { ...config, enabled: false });
}

export async function resetCountingGame(client, guildId, startNumber = 1) {
  const config = await getCountingGameConfig(client, guildId);
  return saveCountingGameConfig(client, guildId, {
    ...config,
    nextNumber: startNumber,
    lastUserId: null,
    currentStreak: 0,
  });
}

export async function recordCorrectCount(client, guildId, userId) {
  const config = await getCountingGameConfig(client, guildId);
  const leaderboard = { ...config.leaderboard };
  leaderboard[userId] = (leaderboard[userId] || 0) + 1;

  const updatedConfig = {
    ...config,
    leaderboard,
    lastUserId: userId,
    currentStreak: (config.currentStreak || 0) + 1,
    bestStreak: Math.max(config.bestStreak || 0, (config.currentStreak || 0) + 1),
    nextNumber: (config.nextNumber || 1) + 1,
  };

  return saveCountingGameConfig(client, guildId, updatedConfig);
}

export function getExpectedCountValue(config) {
  return String(config.nextNumber || 1);
}

export function isValidCountingMessage(content, config) {
  return /^\\d+$/.test(content.trim()) && Number(content.trim()) === (config.nextNumber || 1);
}

export async function activateCountingGame(client, guildId, channelId, system = 'decimal') {
  const normalizedSystem = COUNTING_SYSTEMS[system] ? system : 'decimal';
  const config = normalizeCountingGame({
    enabled: true,
    channelId,
    nextNumber: 1,
    lastUserId: null,
    currentStreak: 0,
    bestStreak: 0,
    leaderboard: {},
  });

  return saveCountingGameConfig(client, guildId, config);
}

export function buildCountingLeaderboard(config, guild) {
  const entries = Object.entries(config.leaderboard || {});
  if (entries.length === 0) {
    return [];
  }

  return entries
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([userId, count], index) => {
      const member = guild?.members?.cache?.get(userId);
      const username = member ? `${member.user.username}#${member.user.discriminator}` : `<@${userId}>`;
      return `**${index + 1}.** ${username} — ${count} ${count === 1 ? 'count' : 'counts'}`;
    });
}
