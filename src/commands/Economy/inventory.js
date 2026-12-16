import { SlashCommandBuilder } from 'discord.js';
import { createEmbed } from '../../utils/embeds.js';
import { getEconomyData } from '../../utils/economy.js';
import { getDropItemById } from '../../services/economy/inventory.js';
import { shopItems } from '../../config/shop/items.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';
export default {
 data:new SlashCommandBuilder().setName('inventory').setDescription('View your economy inventory'),
 category:'Economy',
 execute: async (interaction, config, client) => {
  await InteractionHelper.safeDefer(interaction);
  const data=await getEconomyData(client,interaction.guildId,interaction.user.id);
  const inv=data?.inventory||{};
  const lines=Object.entries(inv).filter(([,q])=>Number(q)>0).map(([id,q])=>{
   const drop=getDropItemById(id); if(drop)return `${drop.emoji} **${drop.name}** — ${q} (${drop.rarity})`;
   const shop=shopItems.find(x=>x.id===id); return shop?`**${shop.name}** — ${q}x`:null;
  }).filter(Boolean);
  const embed=createEmbed({title:`🎒 ${interaction.user.username}'s Inventory`,description:lines.join('\n')||'Your inventory is currently empty.'});
  await InteractionHelper.safeEditReply(interaction,{embeds:[embed]});
 },
};
