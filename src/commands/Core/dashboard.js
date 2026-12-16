import {
    SlashCommandBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    MessageFlags,
} from 'discord.js';
import { createEmbed } from '../../utils/embeds.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';

const DASHBOARD_URL = 'https://aegis-production-de418a6f.up.railway.app';

export default {
    slashOnly: true,
    data: new SlashCommandBuilder()
        .setName('dashboard')
        .setDescription('Get a private link to the Aegis web dashboard'),

    async execute(interaction) {
        const embed = createEmbed({
            title: '🛡️ Aegis Dashboard',
            description: 'Use the button below to open your private dashboard. You may need to sign in with Discord first.',
            color: 'primary',
        });

        const row = new ActionRowBuilder().addComponents(
            new ButtonBuilder()
                .setLabel('Open Dashboard')
                .setStyle(ButtonStyle.Link)
                .setURL(DASHBOARD_URL)
                .setEmoji('🌐'),
        );

        await InteractionHelper.safeReply(interaction, {
            embeds: [embed],
            components: [row],
            flags: MessageFlags.Ephemeral,
        });
    },
};
