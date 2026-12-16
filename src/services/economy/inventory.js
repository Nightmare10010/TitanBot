import { getEconomyData, setEconomyData } from '../../utils/economy.js';

export const DROP_ITEMS = [
  { id: 'sos_lemon', name: 'Lemon', rarity: 'Common', emoji: '🍋', value: 5 },
  { id: 'sos_sword', name: 'Sword', rarity: 'Rare', emoji: '⚔️', value: 40 },
  { id: 'sos_shadow_fruit', name: 'Shadow Fruit', rarity: 'Legendary', emoji: '🌑', value: 150 },
  { id: 'sos_command_block', name: 'Command Block', rarity: 'Mythic', emoji: '🧱', value: 1000 },
];
export const ITEM_VALUES = Object.fromEntries(DROP_ITEMS.map(x => [x.name, x.value]));
const itemForName = name => DROP_ITEMS.find(x => x.name.toLowerCase() === String(name).toLowerCase());

export async function getInventory(client, guildId, userId) {
  const data = await getEconomyData(client, guildId, userId);
  return data?.inventory || {};
}
export async function addItems(client, guildId, userId, item, amount = 1) {
  const data = await getEconomyData(client, guildId, userId);
  const def = itemForName(item.name);
  if (!def || !Number.isInteger(amount) || amount < 1) throw new Error('Invalid item or amount.');
  data.inventory ||= {};
  data.inventory[def.id] = (Number(data.inventory[def.id]) || 0) + amount;
  return setEconomyData(client, guildId, userId, data);
}
export async function removeItems(client, guildId, userId, itemName, amount = 1) {
  const def = itemForName(itemName);
  if (!def || !Number.isInteger(amount) || amount < 1) return false;
  const data = await getEconomyData(client, guildId, userId);
  data.inventory ||= {};
  const current = Number(data.inventory[def.id]) || 0;
  if (current < amount) return false;
  data.inventory[def.id] = current - amount;
  if (!data.inventory[def.id]) delete data.inventory[def.id];
  return await setEconomyData(client, guildId, userId, data);
}
export async function transferItems(client, guildId, fromId, toId, itemName, amount = 1) {
  const def = itemForName(itemName);
  if (!def || !Number.isInteger(amount) || amount < 1 || fromId === toId) return false;
  const from = await getEconomyData(client, guildId, fromId);
  const to = await getEconomyData(client, guildId, toId);
  from.inventory ||= {}; to.inventory ||= {};
  if ((Number(from.inventory[def.id]) || 0) < amount) return false;
  from.inventory[def.id] -= amount;
  if (!from.inventory[def.id]) delete from.inventory[def.id];
  to.inventory[def.id] = (Number(to.inventory[def.id]) || 0) + amount;
  const saved = await setEconomyData(client, guildId, fromId, from);
  if (!saved) return false;
  const received = await setEconomyData(client, guildId, toId, to);
  if (!received) {
    from.inventory[def.id] = (Number(from.inventory[def.id]) || 0) + amount;
    await setEconomyData(client, guildId, fromId, from);
    return false;
  }
  return true;
}
export function getDropItemById(id) { return DROP_ITEMS.find(x => x.id === id); }
