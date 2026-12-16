import { SlashCommandBuilder } from 'discord.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';
import { successEmbed,warningEmbed } from '../../utils/embeds.js';
import { transferItems } from '../../services/economy/inventory.js';
export default {
 data:new SlashCommandBuilder().setName('give').setDescription('Give an SOS item to another member.')
 .addUserOption(o=>o.setName('member').setDescription('Recipient').setRequired(true))
 .addStringOption(o=>o.setName('item').setDescription('Item name').setRequired(true).addChoices({name:'Lemon',value:'Lemon'},{name:'Sword',value:'Sword'},{name:'Shadow Fruit',value:'Shadow Fruit'},{name:'Command Block',value:'Command Block'}))
 .addIntegerOption(o=>o.setName('amount').setDescription('Amount').setMinValue(1).setRequired(false)),
 category:'Economy',
 async execute(i,c,client){await InteractionHelper.safeDefer(i);const to=i.options.getUser('member'),item=i.options.getString('item'),amount=i.options.getInteger('amount')||1;if(!to||to.bot||to.id===i.user.id)return InteractionHelper.safeEditReply(i,{embeds:[warningEmbed('Invalid member','Choose another human member.')]});const ok=await transferItems(client,i.guildId,i.user.id,to.id,item,amount);await InteractionHelper.safeEditReply(i,{embeds:[ok?successEmbed('🎁 Item sent!',`Gave **${amount}× ${item}** to ${to}.`):warningEmbed('Transfer failed','You do not have enough of that item, or the transfer could not be saved.')]});},
 async prefixExecute(i,c,client){return this.execute(i,c,client);}
};
