import { SlashCommandBuilder } from 'discord.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';
import { successEmbed, warningEmbed } from '../../utils/embeds.js';

export default {
  data: new SlashCommandBuilder().setName('hug').setDescription('Send someone a friendly animated hug.')
    .addUserOption(o => o.setName('member1').setDescription('First member').setRequired(true))
    .addUserOption(o => o.setName('member2').setDescription('Second member').setRequired(true)),
  category: 'Fun',
  async execute(interaction) {
    const first = interaction.options.getUser('member1');
    const second = interaction.options.getUser('member2');
    if (!first || !second || first.id === second.id) {
      return InteractionHelper.safeReply(interaction, { embeds: [warningEmbed('🤗 Choose two members', 'Pick two different members to hug.')] });
    }
    await InteractionHelper.safeDefer(interaction);
    const frames = [
      `**${first.username}** is walking toward **${second.username}**… 🤗`,
      `**${first.username}** opens their arms… 🫂`,
      `💙 **${first.username}** gives **${second.username}** a big friendly hug!`,
    ];
    await InteractionHelper.safeEditReply(interaction, { embeds: [successEmbed('🤗 Hug time!', frames[0])] });
    for (const frame of frames.slice(1)) {
      await new Promise(resolve => setTimeout(resolve, 900));
      await InteractionHelper.safeEditReply(interaction, { embeds: [successEmbed('🤗 Hug time!', frame)] });
    }
  },
  async prefixExecute(interaction) { return this.execute(interaction); },
};
