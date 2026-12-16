import { SlashCommandBuilder } from 'discord.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';
import { successEmbed,warningEmbed } from '../../utils/embeds.js';
import { getEconomyData,setEconomyData } from '../../utils/economy.js';
import { DROP_ITEMS } from '../../services/economy/inventory.js';
const choices=DROP_ITEMS.map(x=>({name:x.name,value:x.name}));
export default {
 data:new SlashCommandBuilder().setName('sell').setDescription('Sell an SOS item for coins.')
  .addStringOption(o=>o.setName('item').setDescription('Item name').setRequired(true).addChoices(...choices))
  .addIntegerOption(o=>o.setName('amount').setDescription('Amount').setMinValue(1).setRequired(false)),
 category:'Economy',
 async execute(i,c,client){
  await InteractionHelper.safeDefer(i);
  const itemName=i.options.getString('item'),amount=i.options.getInteger('amount')||1;
  const def=DROP_ITEMS.find(x=>x.name===itemName);
  const data=await getEconomyData(client,i.guildId,i.user.id);
  data.inventory||={};
  const current=Number(data.inventory[def.id])||0;
  if(current<amount)return InteractionHelper.safeEditReply(i,{embeds:[warningEmbed('Not enough items','You do not have enough of that item.')]});
  data.inventory[def.id]=current-amount;if(!data.inventory[def.id])delete data.inventory[def.id];
  const earned=def.value*amount;data.wallet=(Number(data.wallet)||0)+earned;
  const saved=await setEconomyData(client,i.guildId,i.user.id,data);
  await InteractionHelper.safeEditReply(i,{embeds:[saved?successEmbed('💰 Items sold!',`Sold **${amount}× ${itemName}** for **${earned} coins**.`):warningEmbed('Save failed','Your sale could not be saved. Please try again.')]});
 },
 async prefixExecute(i,c,client){return this.execute(i,c,client);}
};
