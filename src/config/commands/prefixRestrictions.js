/** Prefix command restrictions — reserve slash-only behavior for flows that require Discord's native UI. */
export const SLASH_ONLY_COMMANDS = new Set(['configwizard','embedbuilder','wipedata','apply']);
export const GLOBAL_BLOCKED_SUBCOMMANDS = new Set(['dashboard','setup']);
export const GLOBAL_BLOCKED_SUBCOMMAND_GROUPS = new Set(['config']);

// Keep only genuinely interactive setup/dashboard flows slash-only.
// Ordinary command subcommands (including music and channel configuration)
// are allowed through the shared prefix adapter.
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
