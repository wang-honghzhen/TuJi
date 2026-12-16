/** Host metadata, never sent as an extra provider function-schema field. */
export type ToolContextKind = 'read_data' | 'other';
export const TOOL_CONTEXT_KINDS: Readonly<Record<string, ToolContextKind>> = Object.freeze({
  context_read_task_attachments: 'read_data', workspace_view_artifact: 'read_data', workspace_read_work_note: 'read_data',
  workspace_list_sources: 'read_data', workspace_inspect_source: 'read_data', workspace_search_sources: 'read_data',
  workspace_read_source: 'read_data', workspace_view_source: 'read_data', workspace_query_table: 'read_data',
  context_search_history: 'read_data',
  web_search: 'read_data', web_fetch: 'read_data',
  graph_list:'read_data',graph_relations:'read_data',graph_analyze:'read_data',graph_read: 'read_data', graph_read_directory: 'read_data', graph_read_subgraph: 'read_data',
  graph_read_node_content: 'read_data', graph_read_directory_content: 'read_data',
  graph_read_dependencies: 'read_data', graph_read_design_references: 'read_data', graph_search_node_content: 'read_data',
  graph_read_object_field: 'read_data', graph_read_node_edges: 'read_data',
  graph_read_external: 'read_data', graph_neighbors: 'read_data', graph_search: 'read_data',
  graph_outline: 'read_data', workspace_search_artifacts: 'read_data', workspace_read_artifact: 'read_data',
  workspace_search_history: 'read_data', context_read_pages: 'read_data', context_read_children: 'read_data',
  context_read_summary_tree: 'read_data', context_read_task:'read_data', context_read_steps:'read_data', context_restore_records:'read_data',
  context_view: 'read_data',
  graph_read_subgraph_edges:'read_data', graph_read_between_subgraphs:'read_data',
});
export const toolContextKind = (name: string): ToolContextKind => TOOL_CONTEXT_KINDS[name] ?? 'other';
export const isDataRead = (name: string): boolean => toolContextKind(name) === 'read_data';

const ARCHIVE_READ_TOOLS = new Set([
  'context_read_task', 'context_read_steps', 'context_restore_records',
  'context_read_children', 'context_read_summary_tree', 'context_view',
]);
const archivePageKinds = new Set(['task_archive', 'history', 'summary_tree', 'summary_children']);

export function isArchiveReadCall(call: Pick<import('../domain').ToolCallRecord, 'name' | 'readPageOrigins'>): boolean {
  return ARCHIVE_READ_TOOLS.has(call.name) || call.name === 'context_read_pages' && Boolean(call.readPageOrigins?.length)
    && call.readPageOrigins!.every(origin => archivePageKinds.has(origin.kind));
}
