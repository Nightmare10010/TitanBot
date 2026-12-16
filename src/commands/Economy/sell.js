import { SlashCommandBuilder } from 'discord.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';
import { successEmbed,warningEmbed } from '../../utils/embeds.js';
import { getEconomyData,setEconomyData } from '../../utils/economy.js';
import { ITEM_VALUES,removeItems } from '../../services/economy/inventory.js';
export default {
 data:new SlashCommandBuilder().setName('sell').setDescription('Sell an SOS item for coins.')
 .addStringOption(o=>o.setName('item').setDescription('Item name').setRequired(true).addChoices({name:'Lemon',value:'Lemon'},{name:'Sword',value:'Sword'},{name:'Shadow Fruit',value:'Shadow Fruit'},{name:'Command Block',value:'Command Block'}))
 .addIntegerOption(o=>o.setName('amount').setDescription('Amount').setMinValue(1).setRequired(false)),
 category:'Economy',
 async execute(i,c,client){await InteractionHelper.safeDefer(i);const item=i.options.getString('item'),amount=i.options.getInteger('amount')||1;const ok=await removeItems(client,i.guildId,i.user.id,item,amount);if(!ok)return InteractionHelper.safeEditReply(i,{embeds:[warningEmbed('Not enough items','You do not have enough of that item.')]});const data=await getEconomyData(client,i.guildId,i.user.id);const earned=ITEM_VALUES[item]*amount;data.wallet=(Number(data.wallet)||0)+earned;await setEconomyData(client,i.guildId,i.user.id,data);await InteractionHelper.safeEditReply(i,{embeds:[successEmbed('💰 Items sold!',`Sold **${amount}× ${item}** for **${earned} coins**.`)]});},
 async prefixExecute(i,c,client){return this.execute(i,c,client);}
};
