/** Prefix command restrictions — only advanced setup flows stay slash-only. */
export const SLASH_ONLY_COMMANDS = new Set(['configwizard','embedbuilder','wipedata','apply']);
export const GLOBAL_BLOCKED_SUBCOMMANDS = new Set(['dashboard','setup']);
export const GLOBAL_BLOCKED_SUBCOMMAND_GROUPS = new Set(['config']);
export const COMMAND_BLOCKED_SUBCOMMANDS = {
 music:new Set(['shuffle','loop','seek','remove','move','clear','247']),
 birthday:new Set(['setchannel']),
 report:new Set(['setchannel']),
};
function collectSubcommandNames(json){const group=json.options?.find(x=>x.type===2);if(group){const names=[];for(const g of group.options||[])names.push(...(g.options?.map(x=>x.name)||[]));return names;}return(json.options?.filter(x=>x.type===1)||[]).map(x=>x.name);}
function blocked(commandName,name){return !!name&&(GLOBAL_BLOCKED_SUBCOMMANDS.has(name)||COMMAND_BLOCKED_SUBCOMMANDS[commandName]?.has(name));}
export function getPrefixRestriction(command,args,resolveSubcommandAlias){
 if(!command?.data?.toJSON)return{blocked:false};const json=command.data.toJSON(),name=json.name?.toLowerCase();
 if(command.prefixOnly===false||command.slashOnly===true||SLASH_ONLY_COMMANDS.has(name))return{blocked:true,reason:'This command is only available as a slash command.'};
 const [first,second]=args.map(x=>x?.toLowerCase?.()||null),a=first?resolveSubcommandAlias(first):null,b=second?resolveSubcommandAlias(second):null;
 const group=json.options?.find(x=>x.type===2),all=collectSubcommandNames(json);
 if(all.length&&all.every(x=>blocked(name,x)))return{blocked:true,reason:'This command is only available as a slash command.'};
 if(first&&GLOBAL_BLOCKED_SUBCOMMAND_GROUPS.has(first))return{blocked:true,reason:'This configuration flow is only available as a slash command.'};
 if(a&&blocked(name,a)||group&&b&&blocked(name,b))return{blocked:true,reason:'This subcommand is only available as a slash command.'};
 return{blocked:false};
}
export function isPrefixRestrictedCommand(command,args,resolveSubcommandAlias){return getPrefixRestriction(command,args,resolveSubcommandAlias).blocked;}
