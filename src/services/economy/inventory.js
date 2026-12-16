const keyFor = (guildId, userId) => `guild:${guildId}:inventory:${userId}`;

export async function getInventory(client, guildId, userId) {
  if (!client.db) throw new Error('Database is unavailable.');
  const value = await client.db.get(keyFor(guildId, userId), []);
  return Array.isArray(value) ? value : [];
}

export async function saveInventory(client, guildId, userId, inventory) {
  if (!client.db) throw new Error('Database is unavailable.');
  await client.db.set(keyFor(guildId, userId), inventory);
}

export async function addItems(client, guildId, userId, item, amount = 1) {
  const inventory = await getInventory(client, guildId, userId);
  const entry = inventory.find((x) => x.name === item.name);
  if (entry) entry.amount += amount;
  else inventory.push({ ...item, amount });
  await saveInventory(client, guildId, userId, inventory);
}

export async function removeItems(client, guildId, userId, itemName, amount = 1) {
  const inventory = await getInventory(client, guildId, userId);
  const entry = inventory.find((x) => x.name.toLowerCase() === itemName.toLowerCase());
  if (!entry || entry.amount < amount) return false;
  entry.amount -= amount;
  const next = inventory.filter((x) => x.amount > 0);
  await saveInventory(client, guildId, userId, next);
  return true;
}

export const ITEM_VALUES = {
  Lemon: 5,
  Sword: 40,
  'Shadow Fruit': 150,
  'Command Block': 1000,
};
