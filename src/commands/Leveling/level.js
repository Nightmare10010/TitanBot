
import {
    SlashCommandBuilder,
    PermissionFlagsBits,
    ChannelType,
    MessageFlags,
    AttachmentBuilder,
} from 'discord.js';

import { createCanvas, loadImage } from '@napi-rs/canvas';
import { createEmbed } from '../../utils/embeds.js';
import {
    getLevelingConfig,
    saveLevelingConfig,
    getUserLevelData,
    getXpForLevel,
} from '../../services/leveling/leveling.js';
import { botHasPermission } from '../../utils/permissionGuard.js';
import {
    TitanBotError,
    ErrorTypes,
    replyUserError,
} from '../../utils/errorHandler.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';
import { logger } from '../../utils/logger.js';
import levelDashboard from './modules/level_dashboard.js';

function roundedRect(ctx, x, y, width, height, radius) {
    ctx.beginPath();
    ctx.moveTo(x + radius, y);
    ctx.lineTo(x + width - radius, y);
    ctx.arcTo(x + width, y, x + width, y + radius, radius);
    ctx.lineTo(x + width, y + height - radius);
    ctx.arcTo(x + width, y + height, x + width - radius, y + height, radius);
    ctx.lineTo(x + radius, y + height);
    ctx.arcTo(x, y + height, x, y + height - radius, radius);
    ctx.lineTo(x, y + radius);
    ctx.arcTo(x, y, x + radius, y, radius);
    ctx.closePath();
}

async function createLevelCard(user, userData) {
    const width = 1000;
    const height = 340;

    const canvas = createCanvas(width, height);
    const ctx = canvas.getContext('2d');

    const level = userData.level || 0;
    const xp = userData.xp || 0;
    const totalXp = userData.totalXp || 0;
    const xpNeeded = getXpForLevel(level);

    const progress = Math.min(1, Math.max(0, xp / xpNeeded));

    // Background
    const background = ctx.createLinearGradient(0, 0, width, height);
    background.addColorStop(0, '#160D29');
    background.addColorStop(0.5, '#32165B');
    background.addColorStop(1, '#12091F');

    ctx.fillStyle = background;
    ctx.fillRect(0, 0, width, height);

    // Decorative purple glow
    const glow = ctx.createRadialGradient(850, 30, 10, 850, 30, 400);
    glow.addColorStop(0, 'rgba(168, 85, 247, 0.35)');
    glow.addColorStop(1, 'rgba(168, 85, 247, 0)');

    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, width, height);

    // Main card border
    roundedRect(ctx, 20, 20, 960, 300, 25);
    ctx.strokeStyle = 'rgba(192, 132, 252, 0.35)';
    ctx.lineWidth = 2;
    ctx.stroke();

    // Avatar
    const avatarURL = user.displayAvatarURL({
        extension: 'png',
        size: 256,
    });

    const avatar = await loadImage(avatarURL);

    ctx.save();
    ctx.beginPath();
    ctx.arc(155, 155, 76, 0, Math.PI * 2);
    ctx.closePath();
    ctx.clip();

    ctx.drawImage(avatar, 79, 79, 152, 152);
    ctx.restore();

    // Avatar border
    ctx.beginPath();
    ctx.arc(155, 155, 80, 0, Math.PI * 2);
    ctx.strokeStyle = '#C084FC';
    ctx.lineWidth = 5;
    ctx.stroke();

    // Username
    ctx.fillStyle = '#FFFFFF';
    ctx.font = 'bold 38px Sans';
    ctx.fillText(user.username, 275, 112, 650);

    // Level
    ctx.fillStyle = '#D8B4FE';
    ctx.font = 'bold 25px Sans';
    ctx.fillText(`LEVEL ${level}`, 275, 158);

    // Total XP
    ctx.fillStyle = '#E9D5FF';
    ctx.font = '22px Sans';
    ctx.fillText(`${totalXp.toLocaleString()} TOTAL XP`, 275, 198);

    // Progress label
    ctx.fillStyle = '#FFFFFF';
    ctx.font = 'bold 19px Sans';
    ctx.fillText('XP PROGRESS', 80, 255);

    ctx.textAlign = 'right';
    ctx.fillStyle = '#D8B4FE';
    ctx.fillText(`${xp.toLocaleString()} / ${xpNeeded.toLocaleString()} XP`, 920, 255);
    ctx.textAlign = 'left';

    // Progress bar background
    roundedRect(ctx, 80, 270, 840, 20, 10);
    ctx.fillStyle = 'rgba(255, 255, 255, 0.15)';
    ctx.fill();

    // Progress bar fill
    if (progress > 0) {
        const barGradient = ctx.createLinearGradient(80, 0, 920, 0);
        barGradient.addColorStop(0, '#9333EA');
        barGradient.addColorStop(1, '#D8B4FE');

        roundedRect(ctx, 80, 270, Math.max(20, 840 * progress), 20, 10);
        ctx.fillStyle = barGradient;
        ctx.fill();
    }

    return new AttachmentBuilder(await canvas.encode('png'), {
        name: 'level-profile.png',
    });
}

export default {
    data: new SlashCommandBuilder()
        .setName('level')
        .setDescription('Manage the leveling system')
        .setDMPermission(false)

        .addSubcommand((subcommand) =>
            subcommand
                .setName('setup')
                .setDescription('Set up the leveling system — this also enables it')
                .addChannelOption((option) =>
                    option
                        .setName('channel')
                        .setDescription('Channel to send level-up notifications in')
                        .addChannelTypes(ChannelType.GuildText)
                        .setRequired(true),
                )
                .addIntegerOption((option) =>
                    option
                        .setName('xp_min')
                        .setDescription('Minimum XP awarded per message (default: 15)')
                        .setMinValue(1)
                        .setMaxValue(500)
                        .setRequired(false),
                )
                .addIntegerOption((option) =>
                    option
                        .setName('xp_max')
                        .setDescription('Maximum XP awarded per message (default: 25)')
                        .setMinValue(1)
                        .setMaxValue(500)
                        .setRequired(false),
                )
                .addStringOption((option) =>
                    option
                        .setName('message')
                        .setDescription(
                            'Level-up message. Use {user} and {level} as placeholders (default provided)',
                        )
                        .setMaxLength(500)
                        .setRequired(false),
                )
                .addIntegerOption((option) =>
                    option
                        .setName('xp_cooldown')
                        .setDescription('Seconds between XP grants per user (default: 60)')
                        .setMinValue(0)
                        .setMaxValue(3600)
                        .setRequired(false),
                ),
        )

        .addSubcommand((subcommand) =>
            subcommand
                .setName('dashboard')
                .setDescription('Open the interactive leveling configuration dashboard'),
        )

        .addSubcommand((subcommand) =>
            subcommand
                .setName('image')
                .setDescription('View your leveling profile card'),
        ),

    category: 'Leveling',

    async execute(interaction, config, client) {
        const subcommand = interaction.options.getSubcommand();

        const deferred = await InteractionHelper.safeDefer(interaction, {
            flags: MessageFlags.Ephemeral,
        });

        if (!deferred) return;

        // Anyone can view their own level image.
        if (subcommand === 'image') {
            try {
                const userData = await getUserLevelData(
                    client,
                    interaction.guildId,
                    interaction.user.id,
                );

                const attachment = await createLevelCard(
                    interaction.user,
                    userData,
                );

                return await InteractionHelper.safeEditReply(interaction, {
                    content: '💜 Your leveling profile!',
                    files: [attachment],
                });
            } catch (error) {
                logger.error('Failed to create level profile image:', error);

                return await replyUserError(interaction, {
                    type: ErrorTypes.UNKNOWN,
                    message: 'I could not generate your level profile image. Please try again later.',
                });
            }
        }

        // Setup and dashboard require Manage Server.
        if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
            return await replyUserError(interaction, {
                type: ErrorTypes.PERMISSION,
                message: 'You need the **Manage Server** permission to use this command.',
            });
        }

        if (subcommand === 'dashboard') {
            return levelDashboard.execute(interaction, config, client);
        }

        if (subcommand === 'setup') {
            const channel = interaction.options.getChannel('channel');
            const xpMin = interaction.options.getInteger('xp_min') ?? 15;
            const xpMax = interaction.options.getInteger('xp_max') ?? 25;
            const message =
                interaction.options.getString('message') ??
                '{user} has leveled up to level {level}!';
            const xpCooldown = interaction.options.getInteger('xp_cooldown') ?? 60;

            if (xpMin > xpMax) {
                return await replyUserError(interaction, {
                    type: ErrorTypes.VALIDATION,
                    message: `Minimum XP (**${xpMin}**) cannot be greater than maximum XP (**${xpMax}**).`,
                });
            }

            if (!botHasPermission(channel, ['SendMessages', 'EmbedLinks'])) {
                throw new TitanBotError(
                    'Bot missing permissions in the specified channel',
                    ErrorTypes.PERMISSION,
                    `I need **SendMessages** and **EmbedLinks** permissions in ${channel} to send level-up notifications.`,
                );
            }

            const existingConfig = await getLevelingConfig(
                client,
                interaction.guildId,
            );

            if (existingConfig.configured) {
                return await replyUserError(interaction, {
                    type: ErrorTypes.UNKNOWN,
                    message: `The leveling system is already set up on this server (level-up notifications go to <#${existingConfig.levelUpChannel}>).\n\nUse \`/level dashboard\` to adjust any settings.`,
                });
            }

            const newConfig = {
                ...existingConfig,
                configured: true,
                enabled: true,
                levelUpChannel: channel.id,
                xpRange: { min: xpMin, max: xpMax },
                xpCooldown: xpCooldown,
                levelUpMessage: message,
                announceLevelUp: true,
            };

            await saveLevelingConfig(
                client,
                interaction.guildId,
                newConfig,
            );

            logger.info(
                `Leveling system set up in guild ${interaction.guildId}`,
                {
                    channelId: channel.id,
                    xpMin,
                    xpMax,
                    xpCooldown,
                    userId: interaction.user.id,
                },
            );

            return await InteractionHelper.safeEditReply(interaction, {
                embeds: [
                    createEmbed({
                        title: 'Leveling System Set Up',
                        description:
                            `The leveling system is now **enabled** and ready to go.\n\n` +
                            `**Level-up Channel:** ${channel}\n` +
                            `**XP per Message:** ${xpMin} – ${xpMax}\n` +
                            `**XP Cooldown:** ${xpCooldown}s\n` +
                            `**Level-up Message:** \`${message}\`\n\n` +
                            `Use \`/level dashboard\` to adjust any of these settings at any time.`,
                        color: 'success',
                    }),
                ],
            });
        }
    },
};
