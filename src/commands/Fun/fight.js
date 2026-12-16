import { SlashCommandBuilder } from 'discord.js';
import { successEmbed, warningEmbed } from '../../utils/embeds.js';
import { logger } from '../../utils/logger.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';
const rand=(min,max)=>Math.floor(Math.random()*(max-min+1))+min;
const LIMIT=4096;
export default {
 data:new SlashCommandBuilder().setName('fight').setDescription('Simulate a friendly 1v1 battle between two members.')
  .addUserOption(o=>o.setName('member1').setDescription('First fighter').setRequired(true))
  .addUserOption(o=>o.setName('member2').setDescription('Second fighter').setRequired(true)),
 category:'Fun',
 async prefixExecute(i,c,client){return this.execute(i,c,client);},
 async execute(i,config,client){
  const first=i.options.getUser('member1'),second=i.options.getUser('member2');
  if(!first||!second||first.id===second.id)return InteractionHelper.safeReply(i,{embeds:[warningEmbed('⚔️ Choose two fighters','Select two different members.')]});
  if(first.bot||second.bot)return InteractionHelper.safeReply(i,{embeds:[warningEmbed('⚔️ Invalid fighters','Both fighters must be real members, not bots.')]});
  await InteractionHelper.safeDefer(i);
  const winner=rand(0,1)===0?first:second,loser=winner.id===first.id?second:first;
  const rounds=rand(3,7),log=[`⚔️ **${first.username}** faces **${second.username}**! Best of ${rounds} rounds.`];
  const actions=['makes a quick move','lands a clever combo','dodges and counterattacks','uses a playful special move'];
  for(let n=1;n<=rounds;n++){const attacker=rand(0,1)?first:second,target=attacker.id===first.id?second:first;log.push(`**Round ${n}:** ${attacker.username} ${actions[rand(0,actions.length-1)]} against ${target.username}!`);}
  const full=log.join('\n')+`\n\n🏆 **${winner.username}** wins! ${loser.username} puts up a good fight.`;
  await InteractionHelper.safeEditReply(i,{embeds:[successEmbed('🏆 Fight complete!',full.length<=LIMIT?full:full.slice(0,LIMIT-3)+'...')]});
  logger.debug(`Fight command executed between ${first.id} and ${second.id} in guild ${i.guildId}`);
 }
};
