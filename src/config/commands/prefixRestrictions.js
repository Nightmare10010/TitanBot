/** Prefix command restrictions.
 *
 * Prefix execution uses the shared message adapter. Keep this list limited to
 * commands that fundamentally require Discord's native interaction UI.
 * Ordinary commands and subcommands should work with the configured prefix.
 */
export const SLASH_ONLY_COMMANDS = new Set(['configwizard', 'embedbuilder', 'wipedata', 'apply']);

// These subcommands are allowed through the prefix adapter. Commands that
// require a native modal should be handled by their own command implementation.
export const GLOBAL_BLOCKED_SUBCOMMANDS = new Set();
export const GLOBAL_BLOCKED_SUBCOMMAND_GROUPS = new Set();

export const COMMAND_BLOCKED_SUBCOMMANDS = {};

function collectSubcommandNames(json) {
  const group = json.options?.find(option => option.type === 2);
  if (group) {
    const names = [];
    for (const entry of group.options || []) {
      names.push(...(entry.options?.map(option => option.name) || []));
    }
    return names;
  }
  return (json.options?.filter(option => option.type === 1) || []).map(option => option.name);
}

function blocked(commandName, name) {
  return !!name && (
    GLOBAL_BLOCKED_SUBCOMMANDS.has(name) ||
    COMMAND_BLOCKED_SUBCOMMANDS[commandName]?.has(name)
  );
}

export function getPrefixRestriction(command, args, resolveSubcommandAlias) {
  if (!command?.data?.toJSON) return { blocked: false };

  const json = command.data.toJSON();
  const name = json.name?.toLowerCase();

  if (
    command.prefixOnly === false ||
    command.slashOnly === true ||
    SLASH_ONLY_COMMANDS.has(name)
  ) {
    return {
      blocked: true,
      reason: 'This command requires Discord’s slash-command interface.',
    };
  }

  const [first, second] = args.map(value => value?.toLowerCase?.() || null);
  const resolvedFirst = first ? resolveSubcommandAlias(first) : null;
  const resolvedSecond = second ? resolveSubcommandAlias(second) : null;
  const group = json.options?.find(option => option.type === 2);
  const all = collectSubcommandNames(json);

  if (all.length && all.every(subcommand => blocked(name, subcommand))) {
    return { blocked: true, reason: 'This command is only available as a slash command.' };
  }

  if (first && GLOBAL_BLOCKED_SUBCOMMAND_GROUPS.has(first)) {
    return { blocked: true, reason: 'This configuration flow requires the slash-command interface.' };
  }

  if (
    (resolvedFirst && blocked(name, resolvedFirst)) ||
    (group && resolvedSecond && blocked(name, resolvedSecond))
  ) {
    return { blocked: true, reason: 'This subcommand requires the slash-command interface.' };
  }

  return { blocked: false };
}

export function isPrefixRestrictedCommand(command, args, resolveSubcommandAlias) {
  return getPrefixRestriction(command, args, resolveSubcommandAlias).blocked;
}
