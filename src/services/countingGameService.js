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

function normalizeCountingGame(state) {
  const normalized = { ...DEFAULT_COUNTING_GAME, ...(state || {}) };
  normalized.leaderboard = normalized.leaderboard && typeof normalized.leaderboard === 'object'
    ? { ...normalized.leaderboard } : {};
  return normalized;
}

function getStorageKey(guildId) {
  return `${COUNTING_GAME_KEY_PREFIX}${guildId}`;
}

export async function getCountingGameConfig(client, guildId) {
  try {
    return normalizeCountingGame(await client.db.get(getStorageKey(guildId)));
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
  return saveCountingGameConfig(client, guildId, { ...config, nextNumber: startNumber, lastUserId: null, currentStreak: 0 });
}

export async function recordCorrectCount(client, guildId, userId) {
  const config = await getCountingGameConfig(client, guildId);
  const leaderboard = { ...config.leaderboard, [userId]: (config.leaderboard[userId] || 0) + 1 };
  const streak = (config.currentStreak || 0) + 1;
  return saveCountingGameConfig(client, guildId, {
    ...config, leaderboard, lastUserId: userId, currentStreak: streak,
    bestStreak: Math.max(config.bestStreak || 0, streak), nextNumber: (config.nextNumber || 1) + 1,
  });
}

export function getExpectedCountValue(config) {
  return String(config.nextNumber || 1);
}

export function isValidCountingMessage(content, config) {
  const value = content.trim();
  return /^\\d+$/.test(value) && Number(value) === (config.nextNumber || 1);
}

export async function activateCountingGame(client, guildId, channelId) {
  return saveCountingGameConfig(client, guildId, {
    enabled: true, channelId, nextNumber: 1, lastUserId: null,
    currentStreak: 0, bestStreak: 0, leaderboard: {},
  });
}

export function buildCountingLeaderboard(config, guild) {
  return Object.entries(config.leaderboard || {})
    .sort((a, b) => b[1] - a[1]).slice(0, 10)
    .map(([userId, count], index) => {
      const member = guild?.members?.cache?.get(userId);
      const username = member ? member.user.username : `<@${userId}>`;
      return `**${index + 1}.** ${username} — ${count} ${count === 1 ? 'count' : 'counts'}`;
    });
}
