import { SlashCommandBuilder } from 'discord.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';
import { createEmbed, warningEmbed } from '../../utils/embeds.js';

export default {
  data: new SlashCommandBuilder()
    .setName('kill')
    .setDescription('Send a playful fictional kill message.')
    .addUserOption(option =>
      option.setName('user')
        .setDescription('The user to include in the message')
        .setRequired(true)
    ),
  category: 'Fun',
  async execute(interaction) {
    const target = interaction.options.getUser('user');
    if (!target) {
      return InteractionHelper.safeReply(interaction, {
        embeds: [warningEmbed('Missing user', 'Please mention a user.')],
      });
    }
    if (target.id === interaction.user.id) {
      return InteractionHelper.safeReply(interaction, {
        embeds: [warningEmbed('Not so fast', 'You cannot target yourself!')],
      });
    }
    return InteractionHelper.safeReply(interaction, {
      content: `☠️ killed **${target}**`,
      allowedMentions: { users: [target.id] },
    });
  },
  async prefixExecute(interaction) {
    return this.execute(interaction);
  },
};
