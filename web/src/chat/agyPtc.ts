/** AGY's ACP title, installed eager name and HAPI's call_mcp_tool normalization. */
const AGY_PTC_TOOL_NAMES = new Set(['AgyPTC', 'Run mcp_agy-ptc_vm_exec', 'mcp_agy-ptc_vm_exec', 'mcp__agy-ptc_vm__exec'])

export function isAgyPtcToolName(name: string): boolean {
    return AGY_PTC_TOOL_NAMES.has(name)
}
