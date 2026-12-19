import {
  SlashCommandBuilder,
  EmbedBuilder,
  PermissionFlagsBits,
} from 'discord.js';

const SUGGESTION_MARKER = 'Aegis Suggestion';
const PENDING_COLOR = 0xF1C40F;
const APPROVED_COLOR = 0x2ECC71;

export default {
  data: new SlashCommandBuilder()
    .setName('suggestion')
    .setDescription('Submit and manage server suggestions')
    .addSubcommand(subcommand =>
      subcommand
        .setName('suggest')
        .setDescription('Submit a suggestion to this channel')
        .addStringOption(option =>
          option
            .setName('text')
            .setDescription('Write your suggestion')
            .setRequired(true)
            .setMaxLength(4000)
        )
    )
    .addSubcommand(subcommand =>
      subcommand
        .setName('approve')
        .setDescription('Approve a suggestion using its message ID')
        .addStringOption(option =>
          option
            .setName('message_id')
            .setDescription('The ID of the suggestion message')
            .setRequired(true)
        )
    ),

  category: 'Community',

  async execute(interaction) {
    if (!interaction.inGuild()) {
      return interaction.reply({
        content: 'This command can only be used in a server.',
        ephemeral: true,
      });
    }

    const subcommand = interaction.options.getSubcommand();

    if (subcommand === 'suggest') {
      const text = interaction.options.getString('text', true).trim();
      if (!text) {
        return interaction.reply({
          content: 'Please enter a suggestion before submitting.',
          ephemeral: true,
        });
      }

      const embed = new EmbedBuilder()
        .setColor(PENDING_COLOR)
        .setTitle('💡 New Suggestion')
        .setDescription(text)
        .setAuthor({
          name: interaction.user.tag,
          iconURL: interaction.user.displayAvatarURL(),
        })
        .addFields({ name: 'Status', value: '🟡 Pending', inline: true })
        .setFooter({ text: SUGGESTION_MARKER })
        .setTimestamp();

      const suggestionMessage = await interaction.channel.send({
        embeds: [embed],
        allowedMentions: { parse: [] },
      });

      embed.addFields({
        name: 'Message ID',
        value: '`' + suggestionMessage.id + '`',
        inline: true,
      });
      await suggestionMessage.edit({ embeds: [embed] });

      return interaction.reply({
        content: `Your suggestion has been submitted! Message ID: \`${suggestionMessage.id}\``,
        ephemeral: true,
      });
    }

    if (subcommand === 'approve') {
      if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageMessages)) {
        return interaction.reply({
          content: 'You need the **Manage Messages** permission to approve suggestions.',
          ephemeral: true,
        });
      }

      const messageId = interaction.options.getString('message_id', true).trim();
      if (!/^\d{17,20}$/.test(messageId)) {
        return interaction.reply({
          content: 'That message ID is not valid. Please provide the suggestion message ID.',
          ephemeral: true,
        });
      }

      await interaction.deferReply({ ephemeral: true });

      let suggestionMessage = null;
      const channels = await interaction.guild.channels.fetch();

      for (const channel of channels.values()) {
        if (!channel?.isTextBased() || !channel.messages) continue;
        try {
          const candidate = await channel.messages.fetch(messageId);
          if (candidate.guildId !== interaction.guildId) continue;
          const candidateEmbed = candidate.embeds[0];
          if (!candidateEmbed || candidateEmbed.footer?.text !== SUGGESTION_MARKER) {
            continue;
          }
          suggestionMessage = candidate;
          break;
        } catch {
          // The message may be in another channel or inaccessible to the bot.
        }
      }

      if (!suggestionMessage) {
        return interaction.editReply(
          'I could not find a suggestion with that message ID in this server. Make sure the bot can view the channel and read its message history.'
        );
      }

      const oldEmbed = suggestionMessage.embeds[0];
      const currentStatus = oldEmbed.fields?.find(field => field.name === 'Status')?.value;
      if (currentStatus === '🟢 Approved') {
        return interaction.editReply('That suggestion has already been approved.');
      }

      const updatedEmbed = EmbedBuilder.from(oldEmbed)
        .setColor(APPROVED_COLOR)
        .setFields(
          ...(oldEmbed.fields || []).filter(field => field.name !== 'Status'),
          { name: 'Status', value: '🟢 Approved', inline: true },
        );

      await suggestionMessage.edit({ embeds: [updatedEmbed] });

      return interaction.editReply(
        `Suggestion approved successfully: https://discord.com/channels/${interaction.guildId}/${suggestionMessage.channelId}/${suggestionMessage.id}`
      );
    }
  },
};
