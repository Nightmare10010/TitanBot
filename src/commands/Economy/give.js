import { SlashCommandBuilder } from 'discord.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';
import { successEmbed,warningEmbed } from '../../utils/embeds.js';
import { addItems,getInventory,removeItems } from '../../services/economy/inventory.js';
export default {
 data:new SlashCommandBuilder().setName('give').setDescription('Give an item to another member.')
 .addUserOption(o=>o.setName('member').setDescription('Recipient').setRequired(true))
 .addStringOption(o=>o.setName('item').setDescription('Item name').setRequired(true).addChoices({name:'Lemon',value:'Lemon'},{name:'Sword',value:'Sword'},{name:'Shadow Fruit',value:'Shadow Fruit'},{name:'Command Block',value:'Command Block'}))
 .addIntegerOption(o=>o.setName('amount').setDescription('Amount').setMinValue(1).setRequired(false)),
 category:'Economy',
 async execute(i,c,client){await InteractionHelper.safeDefer(i);const to=i.options.getUser('member'),item=i.options.getString('item'),amount=i.options.getInteger('amount')||1;if(!to||to.bot||to.id===i.user.id)return InteractionHelper.safeEditReply(i,{embeds:[warningEmbed('Invalid member','Choose another human member.')]});const inv=await getInventory(client,i.guildId,i.user.id),entry=inv.find(x=>x.name.toLowerCase()===item.toLowerCase());if(!entry||entry.amount<amount)return InteractionHelper.safeEditReply(i,{embeds:[warningEmbed('Not enough items','You do not have enough of that item.')]});await removeItems(client,i.guildId,i.user.id,item,amount);await addItems(client,i.guildId,to.id,{name:entry.name,rarity:entry.rarity},amount);await InteractionHelper.safeEditReply(i,{embeds:[successEmbed('🎁 Sent!',`Gave ${amount}× **${item}** to ${to}.`)]});},
 async prefixExecute(i,c,client){return this.execute(i,c,client);}
};