import { SlashCommandBuilder, EmbedBuilder } from 'discord.js';

const MAX_SNIPE_INDEX = 100;

export default {
  data: new SlashCommandBuilder()
    .setName('snipe')
    .setDescription('Show a recently deleted message from this channel')
    .addIntegerOption(option =>
      option
        .setName('index')
        .setDescription('1 = newest deleted message, 2 = previous, and so on')
        .setRequired(true)
        .setMinValue(1)
        .setMaxValue(MAX_SNIPE_INDEX)
    ),

  category: 'Moderation',

  async execute(interaction) {
    if (!interaction.inGuild()) {
      return interaction.reply({
        content: 'This command can only be used in a server.',
        ephemeral: true,
      });
    }

    const index = interaction.options.getInteger('index', true);
    const deletedMessages = interaction.client.snipeCache?.get(interaction.channelId) || [];
    const deletedMessage = deletedMessages[index - 1];

    if (!deletedMessage) {
      const available = deletedMessages.length;
      return interaction.reply({
        content: available === 0
          ? 'There are no recently deleted messages saved in this channel.'
          : `I only have ${available} deleted message(s) saved in this channel. Choose an index from 1 to ${available}.`,
        ephemeral: true,
      });
    }

    const embed = new EmbedBuilder()
      .setColor(0x5865F2)
      .setTitle(`Deleted Message • #${index}`)
      .setDescription(
        deletedMessage.content
          ? deletedMessage.content.slice(0, 4000)
          : '*No text content.*'
      )
      .addFields(
        {
          name: 'Author',
          value: deletedMessage.authorId
            ? `<@${deletedMessage.authorId}> (\x60${deletedMessage.authorTag}\x60)`
            : deletedMessage.authorTag,
          inline: true,
        },
        {
          name: 'Deleted',
          value: `<t:${Math.floor(deletedMessage.deletedTimestamp / 1000)}:R>`,
          inline: true,
        },
      )
      .setTimestamp(deletedMessage.createdTimestamp);

    if (deletedMessage.authorAvatar) {
      embed.setAuthor({
        name: deletedMessage.authorTag,
        iconURL: deletedMessage.authorAvatar,
      });
    }

    const imageAttachment = deletedMessage.attachments.find(attachment =>
      attachment.contentType?.startsWith('image/'),
    );

    if (imageAttachment) {
      embed.setImage(imageAttachment.url);
    }

    const otherAttachments = deletedMessage.attachments
      .filter(attachment => attachment.url !== imageAttachment?.url)
      .slice(0, 5);

    if (otherAttachments.length) {
      embed.addFields({
        name: 'Attachments',
        value: otherAttachments
          .map(attachment => `[${attachment.name}](${attachment.url})`)
          .join('\n')
          .slice(0, 1024),
      });
    }

    return interaction.reply({
      embeds: [embed],
      allowedMentions: { parse: [] },
    });
  },
};
