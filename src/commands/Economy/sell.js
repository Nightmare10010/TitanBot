import { SlashCommandBuilder } from 'discord.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';
import { successEmbed,warningEmbed } from '../../utils/embeds.js';
import { ITEM_VALUES,removeItems } from '../../services/economy/inventory.js';
export default {
 data:new SlashCommandBuilder().setName('sell').setDescription('Sell an item from your inventory.')
 .addStringOption(o=>o.setName('item').setDescription('Item name').setRequired(true).addChoices({name:'Lemon',value:'Lemon'},{name:'Sword',value:'Sword'},{name:'Shadow Fruit',value:'Shadow Fruit'},{name:'Command Block',value:'Command Block'}))
 .addIntegerOption(o=>o.setName('amount').setDescription('Amount').setMinValue(1).setRequired(false)),
 category:'Economy',
 async execute(i,c,client){await InteractionHelper.safeDefer(i);const item=i.options.getString('item'),amount=i.options.getInteger('amount')||1;const ok=await removeItems(client,i.guildId,i.user.id,item,amount);await InteractionHelper.safeEditReply(i,{embeds:[ok?successEmbed('💰 Sold!',`Sold ${amount}× **${item}** for **${ITEM_VALUES[item]*amount} coins**.`):warningEmbed('Not enough items','You do not have enough of that item.')]});},
 async prefixExecute(i,c,client){return this.execute(i,c,client);}
};