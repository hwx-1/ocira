# 记忆相关 SQLite 结构差异

由 `check-memory-upgrade.mjs <历史引擎入口> --schema` 生成。只统计旧引擎首次写入及切换新引擎后的结构，不含业务数据。

本次历史入口对应 `5fb18ca64afcff98fa7874c76bf906a377cbc432`。两侧使用同一临时库和 SQLite 3.49.2，版本来自 Node 驱动。

按对象名或目标表名含 memor 筛选，另含 SQL 涉及记忆的触发器。索引仅统计显式定义，排除 SQLite 自动索引。表、显式索引、触发器数量依次为 14 / 9 / 21 → 29 / 17 / 59。

## 表和列

列名后为 SQLite 声明类型。`!` 表示非空约束，`#` 后为主键中的序号。新增或移除的列单独标出。

| 表 | 旧版保留列 | 新增列 | 移除列 |
| --- | --- | --- | --- |
| `chat_memory_policy` | `session_id TEXT #1`、`read_memory INTEGER!`、`contribute INTEGER`、`contribution_version INTEGER!` | `read_version INTEGER!` | — |
| `memories` | `id TEXT #1`、`scope TEXT!`、`project_path TEXT`、`content TEXT!`、`created_at INTEGER!`、`updated_at INTEGER!`、`bot_id TEXT`、`source TEXT!`、`pinned INTEGER!`、`source_task_id TEXT`、`source_session_id TEXT`、`content_key TEXT` | `quarantined INTEGER!`、`memory_state TEXT!`、`valid_until INTEGER`、`owner_id TEXT!` | — |
| `memory_candidates` | `id TEXT #1`、`owner TEXT!`、`project_path TEXT!`、`project_created_at INTEGER!`、`recipe TEXT!`、`state TEXT!`、`content TEXT!`、`source_task_id TEXT`、`source_round INTEGER`、`source_attempt_id TEXT`、`revision INTEGER!`、`created_at INTEGER!` | — | — |
| `memory_capture_operations` | `scope TEXT! #1`、`scope_id TEXT! #2`、`operation_id TEXT! #3` | — | — |
| `memory_claim_pending` | — | `memory_id TEXT! #1` | — |
| `memory_deleted_ids` | — | `id TEXT! #1` | — |
| `memory_documents` | — | `id INTEGER #1`、`memory_id TEXT!`、`lexicon INTEGER!`、`terms TEXT!` | — |
| `memory_index_migrations` | — | `version INTEGER #1` | — |
| `memory_index_pending` | — | `memory_id TEXT! #1` | — |
| `memory_lexicons` | — | `id INTEGER #1`、`scope TEXT!`、`owner TEXT!` | — |
| `memory_policy_state` | — | `id INTEGER #1`、`enabled INTEGER!`、`auto_save INTEGER!`、`read_epoch INTEGER!`、`save_epoch INTEGER!`、`revision INTEGER!`、`projection_state TEXT!`、`semantic_search INTEGER!` | — |
| `memory_postings` | — | `term INTEGER! #1`、`segment INTEGER! #2`、`bits INTEGER!` | — |
| `memory_search_rows` | `memory_id TEXT #1`、`version INTEGER!` | `embedding_model TEXT`、`embedding BLOB` | — |
| `memory_search_terms` | `scope TEXT! #1`、`scope_id TEXT! #2`、`term TEXT! #3`、`memory_id TEXT! #4` | — | — |
| `memory_summary_projects` | `owner TEXT! #1`、`path TEXT! #2`、`born INTEGER! #3`、`token TEXT!`、`last_scan INTEGER` | — | — |
| `memory_summary_reviews` | `id TEXT #1`、`owner TEXT!`、`path TEXT!`、`born INTEGER!`、`fact_key TEXT!`、`content TEXT!`、`sources TEXT!`、`created_at INTEGER!`、`pending INTEGER!`、`approved INTEGER!` | — | — |
| `memory_summary_sources` | `owner TEXT!`、`path TEXT!`、`born INTEGER!`、`kind TEXT! #1`、`id TEXT! #2`、`turns TEXT!`、`enabled INTEGER!`、`touched INTEGER!`、`nonce TEXT!` | — | — |
| `memory_terms` | — | `id INTEGER #1`、`lexicon INTEGER!`、`digest BLOB!` | — |
| `memory_tombstones` | `scope TEXT! #1`、`scope_id TEXT! #2`、`content_key TEXT! #3` | — | — |
| `memory_vector_blocks` | — | `leaf INTEGER #1`、`ids TEXT!`、`codes BLOB!` | — |
| `memory_vector_entries` | — | `memory_id TEXT! #1`、`scope TEXT!`、`owner TEXT!`、`leaf INTEGER` | — |
| `memory_vector_nodes` | — | `id INTEGER #1`、`scope TEXT!`、`owner TEXT!`、`bucket TEXT!`、`parent INTEGER!`、`leaf INTEGER!`、`size INTEGER!`、`total BLOB!`、`dirty INTEGER!` | — |
| `memory_vector_outliers` | — | `leaf INTEGER! #1`、`memory_id TEXT! #2`、`scope TEXT!`、`owner TEXT!`、`bucket TEXT!`、`similarity REAL!` | — |
| `memory_vector_state` | — | `scope TEXT! #1`、`owner TEXT! #2`、`generation TEXT!` | — |
| `memory_write_receipts` | — | `owner TEXT! #1`、`request_id TEXT! #2`、`digest TEXT!`、`record TEXT`、`version INTEGER`、`outcome TEXT!` | — |
| `project_memory_claims` | `memory_id TEXT #1`、`path TEXT!`、`group_key TEXT!`、`topic TEXT!`、`kind TEXT!`、`value TEXT!`、`fact_key TEXT!` | — | — |
| `project_memory_claims_migrations` | `version INTEGER #1` | — | — |
| `project_memory_provenance` | `memory_id TEXT #1`、`evidence TEXT`、`evidence_owner TEXT`、`superseded_at INTEGER`、`superseded_by TEXT` | — | — |
| `task_memory_policy` | `task_id TEXT #1`、`read_memory INTEGER!`、`contribute INTEGER`、`contribution_version INTEGER!` | `read_version INTEGER!` | — |

## 显式索引和触发器

“定义变化”按 SQL 原文比较，包含格式变更。

| 类型 | 对象 | 目标表 | 结果 |
| --- | --- | --- | --- |
| index | `idx_memories_browse` | `memories` | 新增 |
| index | `idx_memories_context_pinned` | `memories` | 移除 |
| index | `idx_memories_context_source` | `memories` | 定义变化 |
| index | `idx_memories_missing_key` | `memories` | 新增 |
| index | `idx_memories_pinned` | `memories` | 新增 |
| index | `idx_memories_scope_content` | `memories` | 定义变化 |
| index | `idx_memories_vector_order` | `memories` | 新增 |
| index | `idx_memory_candidates_pending` | `memory_candidates` | 保留 |
| index | `idx_memory_search_row` | `memory_search_terms` | 保留 |
| index | `idx_memory_vector_children` | `memory_vector_nodes` | 新增 |
| index | `idx_memory_vector_dirty` | `memory_vector_nodes` | 新增 |
| index | `idx_memory_vector_leaf` | `memory_vector_entries` | 新增 |
| index | `idx_memory_vector_outliers` | `memory_vector_outliers` | 新增 |
| index | `idx_memory_vector_pending` | `memory_vector_entries` | 新增 |
| index | `idx_project_memory_claims_scope` | `project_memory_claims` | 保留 |
| index | `idx_project_memory_successor` | `project_memory_provenance` | 保留 |
| index | `idx_summary_opted` | `memory_summary_sources` | 保留 |
| index | `idx_summary_pending` | `memory_summary_reviews` | 保留 |
| trigger | `chat_memory_policy_read_epoch` | `chat_memory_policy` | 新增 |
| trigger | `chat_memory_policy_read_initial` | `chat_memory_policy` | 新增 |
| trigger | `memory_candidates_attempt_removed` | `task_attempts` | 保留 |
| trigger | `memory_candidates_checkpoint_removed` | `task_checkpoints` | 保留 |
| trigger | `memory_candidates_disable` | `task_memory_policy` | 新增 |
| trigger | `memory_candidates_global_revoke` | `memory_policy_state` | 新增 |
| trigger | `memory_candidates_project_removed` | `projects` | 保留 |
| trigger | `memory_candidates_revoke` | `task_memory_policy` | 新增 |
| trigger | `memory_candidates_task_removed` | `tasks` | 保留 |
| trigger | `memory_claim_changed` | `memories` | 新增 |
| trigger | `memory_claim_created` | `memories` | 新增 |
| trigger | `memory_claim_deleted` | `memories` | 新增 |
| trigger | `memory_deny_deleted_insert` | `memories` | 新增 |
| trigger | `memory_deny_deleted_move` | `memories` | 新增 |
| trigger | `memory_document_delete` | `memory_documents` | 新增 |
| trigger | `memory_eligibility_change` | `memories` | 新增 |
| trigger | `memory_forget_id` | `memories` | 新增 |
| trigger | `memory_index_audit_legacy` | `memory_search_rows` | 新增 |
| trigger | `memory_index_created` | `memories` | 新增 |
| trigger | `memory_index_invalidated` | `memory_search_rows` | 新增 |
| trigger | `memory_index_legacy_insert` | `memory_search_rows` | 新增 |
| trigger | `memory_index_moved` | `memories` | 新增 |
| trigger | `memory_index_publish` | `memory_search_rows` | 新增 |
| trigger | `memory_index_removed` | `memories` | 新增 |
| trigger | `memory_index_republish` | `memory_search_rows` | 新增 |
| trigger | `memory_search_delete` | `memories` | 保留 |
| trigger | `memory_search_invalidate` | `memories` | 保留 |
| trigger | `memory_search_owner_change` | `memories` | 新增 |
| trigger | `memory_segment_empty` | `memory_postings` | 新增 |
| trigger | `memory_unknown_evidence_insert` | `project_memory_provenance` | 新增 |
| trigger | `memory_unknown_evidence_update` | `project_memory_provenance` | 新增 |
| trigger | `memory_unknown_scope_insert` | `memories` | 新增 |
| trigger | `memory_unknown_scope_update` | `memories` | 新增 |
| trigger | `memory_vector_archive_insert` | `project_memory_provenance` | 新增 |
| trigger | `memory_vector_archive_update` | `project_memory_provenance` | 新增 |
| trigger | `project_memory_claims_delete` | `memories` | 保留 |
| trigger | `project_memory_claims_project_remove` | `projects` | 移除 |
| trigger | `project_memory_detach_evidence` | `projects` | 新增 |
| trigger | `project_memory_provenance_delete` | `memories` | 保留 |
| trigger | `project_memory_provenance_project_remove` | `projects` | 移除 |
| trigger | `project_memory_unbind` | `projects` | 新增 |
| trigger | `summary_archive_chat` | `chat_sessions` | 保留 |
| trigger | `summary_archive_task` | `tasks` | 保留 |
| trigger | `summary_change_source` | `memory_summary_sources` | 保留 |
| trigger | `summary_chat_recall` | `chat_messages` | 保留 |
| trigger | `summary_drop_chat` | `chat_sessions` | 保留 |
| trigger | `summary_drop_project` | `projects` | 保留 |
| trigger | `summary_drop_task` | `tasks` | 保留 |
| trigger | `summary_global_revoke` | `memory_policy_state` | 新增 |
| trigger | `summary_revoke_source` | `memory_summary_sources` | 保留 |
| trigger | `summary_task_edit` | `task_checkpoints` | 保留 |
| trigger | `summary_task_forget` | `task_transcript` | 保留 |
| trigger | `summary_task_retry` | `task_rounds` | 保留 |
| trigger | `task_memory_policy_read_epoch` | `task_memory_policy` | 新增 |
| trigger | `task_memory_policy_read_initial` | `task_memory_policy` | 新增 |
| trigger | `vector_block_delete` | `memory_vector_nodes` | 新增 |
| trigger | `vector_block_dirty` | `memory_vector_nodes` | 新增 |
| trigger | `vector_entry_change` | `memory_search_rows` | 新增 |
| trigger | `vector_entry_delete` | `memory_search_rows` | 新增 |
| trigger | `vector_entry_insert` | `memory_search_rows` | 新增 |
| trigger | `vector_outlier_delete` | `memory_vector_blocks` | 新增 |
