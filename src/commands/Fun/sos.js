import { SlashCommandBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';
import { createEmbed, warningEmbed } from '../../utils/embeds.js';
import { addItems } from '../../services/economy/inventory.js';

const ITEMS = [
  { name: 'Lemon', rarity: 'Common', weight: 95, emoji: '🍋' },
  { name: 'Sword', rarity: 'Rare', weight: 65, emoji: '⚔️' },
  { name: 'Shadow Fruit', rarity: 'Legendary', weight: 35, emoji: '🌑' },
  { name: 'Command Block', rarity: 'Mythic', weight: 1, emoji: '🧱' },
];

function drop() {
  const totalWeight = ITEMS.reduce((sum, item) => sum + item.weight, 0);
  let roll = Math.random() * totalWeight;
  for (const item of ITEMS) {
    roll -= item.weight;
    if (roll < 0) return item;
  }
  return ITEMS[0];
}

export default {
  data: new SlashCommandBuilder()
    .setName('sos')
    .setDescription('Play Split or Steal with another member.')
    .addUserOption(option =>
      option.setName('opponent').setDescription('Your opponent').setRequired(true)
    ),
  category: 'Fun',

  async execute(interaction, config, client) {
    const opponent = interaction.options.getUser('opponent');
    const player = interaction.user;

    if (!opponent || opponent.bot || opponent.id === player.id) {
      return InteractionHelper.safeReply(interaction, {
        embeds: [warningEmbed('Invalid opponent', 'Choose another human member.')],
      });
    }

    // Reveal the exact prize before either player makes a choice.
    const item = drop();
    const id = `sos-${interaction.id || Date.now()}`;
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(id + '-split').setLabel('Split').setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(id + '-steal').setLabel('Steal').setStyle(ButtonStyle.Danger),
    );

    await interaction.reply({
      embeds: [createEmbed({
        title: '🤝 Split or Steal',
        description:
          `${player} challenged ${opponent}!\n\n` +
          `🎁 **Prize:** ${item.emoji} **${item.name}**\n` +
          `✨ **Rarity:** **${item.rarity}**\n\n` +
          'Both players secretly choose Split or Steal. You have 30 seconds.',
        color: 'primary',
      })],
      components: [row],
    });

    const message = await interaction.fetchReply();
    const choices = new Map();
    const collector = message.createMessageComponentCollector({
      time: 30000,
      filter: component => [player.id, opponent.id].includes(component.user.id) &&
        component.customId.startsWith(id),
    });

    collector.on('collect', async component => {
      if (choices.has(component.user.id)) {
        return component.reply({ content: 'You already chose!', ephemeral: true });
      }
      choices.set(component.user.id, component.customId.endsWith('steal') ? 'steal' : 'split');
      await component.reply({ content: 'Choice locked. Waiting for the other player…', ephemeral: true });
      if (choices.size === 2) collector.stop();
    });

    collector.on('end', async () => {
      const playerChoice = choices.get(player.id);
      const opponentChoice = choices.get(opponent.id);

      if (!playerChoice || !opponentChoice) {
        return message.edit({
          embeds: [warningEmbed('Game expired', 'Both players did not choose. No items awarded.')],
          components: [],
        }).catch(() => {});
      }

      let result;
      if (playerChoice === 'steal' && opponentChoice === 'split') {
        await addItems(client, interaction.guildId, player.id, item, 2);
        result = `${player} chose Steal and wins **2×** ${item.emoji} **${item.name}** (${item.rarity})!`;
      } else if (playerChoice === 'split' && opponentChoice === 'steal') {
        await addItems(client, interaction.guildId, opponent.id, item, 2);
        result = `${opponent} chose Steal and wins **2×** ${item.emoji} **${item.name}** (${item.rarity})!`;
      } else if (playerChoice === 'split' && opponentChoice === 'split') {
        await addItems(client, interaction.guildId, player.id, item);
        await addItems(client, interaction.guildId, opponent.id, item);
        result = `Both chose Split!\n${player}: ${item.emoji} **${item.name}** ×1 (${item.rarity})\n${opponent}: ${item.emoji} **${item.name}** ×1 (${item.rarity})`;
      } else {
        result = 'Both chose Steal. Nobody receives the prize!';
      }

      await message.edit({
        embeds: [createEmbed({ title: '🎲 Results', description: result, color: 'success' })],
        components: [],
      }).catch(() => {});
    });
  },

  async prefixExecute(interaction, config, client) {
    return this.execute(interaction, config, client);
  },
};
