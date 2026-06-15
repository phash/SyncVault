// ---------------------------------------------------------------------------
// SyncVault — MiniPipelineView
// ---------------------------------------------------------------------------
// Compact read-only visualization of a job's pipeline during execution.
// Shows nodes with status highlighting (pending / active / done).
// Uses simple SVG instead of full ReactFlow for lightweight rendering.
// ---------------------------------------------------------------------------

import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Job, SyncProgress } from '@syncvault/core';
import { useServiceApi } from '../hooks/useServiceApi.js';
import type { PipelineNodeData } from '../pipeline/types.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface PipelineNode {
  id: string;
  label: string;
  icon: string;
  category: string;
}

export interface MiniPipelineViewProps {
  jobId: string;
  progress: SyncProgress;
}

type NodeStatus = 'pending' | 'active' | 'done';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function getNodeStatus(index: number, totalNodes: number, progress: SyncProgress): NodeStatus {
  if (totalNodes <= 1) return 'active';

  const pct = progress.filesTotal > 0 ? progress.filesCopied / progress.filesTotal : 0;

  // Estimate which node is active based on progress percentage
  const activeIndex = Math.min(Math.floor(pct * totalNodes), totalNodes - 1);

  if (index < activeIndex) return 'done';
  if (index === activeIndex) return 'active';
  return 'pending';
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function MiniPipelineView({ jobId, progress }: MiniPipelineViewProps): React.JSX.Element {
  const { t } = useTranslation();
  const api = useServiceApi();
  const [nodes, setNodes] = useState<PipelineNode[]>([]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const job: Job = await api.fetchJob(jobId);
        // Extract pipeline nodes from the job's metadata if available
        const pipelineNodes: PipelineNode[] = [];

        // Source
        if (job.source) {
          pipelineNodes.push({
            id: 'source',
            label: t(`pipeline.nodes.${job.source.type}Source`, job.source.type),
            icon: '\uD83D\uDCC2',
            category: 'source',
          });
        }

        // Filters (if any include/exclude patterns are set)
        if (job.filters?.include?.length || job.filters?.exclude?.length) {
          pipelineNodes.push({
            id: 'filter',
            label: t('pipeline.nodes.filter'),
            icon: '\uD83D\uDD0D',
            category: 'action',
          });
        }

        // Destination
        if (job.destination) {
          pipelineNodes.push({
            id: 'destination',
            label: t(`pipeline.nodes.${job.destination.type}Dest`, job.destination.type),
            icon: '\uD83D\uDCE5',
            category: 'destination',
          });
        }

        // If pipeline metadata with nodes is available (workflow jobs)
        const jobRecord = job as unknown as Record<string, unknown>;
        if (jobRecord['pipeline']) {
          const pipeline = jobRecord['pipeline'] as {
            nodes?: Array<{ id: string; data?: PipelineNodeData }>;
          };
          if (pipeline.nodes && pipeline.nodes.length > 0) {
            pipelineNodes.length = 0; // clear simple nodes
            for (const n of pipeline.nodes) {
              if (n.data) {
                pipelineNodes.push({
                  id: n.id,
                  label: n.data.label,
                  icon: n.data.icon,
                  category: n.data.category,
                });
              }
            }
          }
        }

        // Fallback: at least show source → destination
        if (pipelineNodes.length === 0) {
          pipelineNodes.push(
            {
              id: 'src',
              label: t('jobEditor.step2.source'),
              icon: '\uD83D\uDCC2',
              category: 'source',
            },
            {
              id: 'dst',
              label: t('jobEditor.step2.destination'),
              icon: '\uD83D\uDCE5',
              category: 'destination',
            },
          );
        }

        if (!cancelled) setNodes(pipelineNodes);
      } catch {
        // Silent fail — mini pipeline is non-essential
      }
    })();
    return () => {
      cancelled = true;
    };
    // UI-06: intentionally exclude `t` from the deps. `t` changes identity on
    // every i18n event, which previously re-fired this HTTP fetch (potentially
    // once per WS progress event, since the parent re-mounts this component on
    // each render). The pipeline nodes are static per job — refetching to pick
    // up a label re-translation is wasteful. Labels resolve at fetch time;
    // they refresh on the next genuine jobId change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jobId, api]);

  if (nodes.length === 0) return <></>;

  const nodeWidth = 90;
  const nodeHeight = 36;
  const gap = 24;
  const totalWidth = nodes.length * nodeWidth + (nodes.length - 1) * gap;
  const svgWidth = Math.max(totalWidth + 20, 200);
  const svgHeight = 56;

  return (
    <div
      className="sv-mini-pipeline"
      data-testid="mini-pipeline"
      aria-label={t('dashboard.pipelineView')}
    >
      <svg
        width="100%"
        height={svgHeight}
        viewBox={`0 0 ${svgWidth} ${svgHeight}`}
        preserveAspectRatio="xMidYMid meet"
      >
        {nodes.map((node, idx) => {
          const x = 10 + idx * (nodeWidth + gap);
          const y = 10;
          const status = getNodeStatus(idx, nodes.length, progress);
          const statusClass = `sv-mini-pipeline__node--${status}`;

          return (
            <g key={node.id} data-testid={`mini-node-${status}`}>
              {/* Connector line */}
              {idx > 0 && (
                <line
                  x1={x - gap}
                  y1={y + nodeHeight / 2}
                  x2={x}
                  y2={y + nodeHeight / 2}
                  stroke="var(--sv-border, #444)"
                  strokeWidth={1.5}
                />
              )}
              {/* Node rect */}
              <rect
                x={x}
                y={y}
                width={nodeWidth}
                height={nodeHeight}
                rx={6}
                className={statusClass}
                fill={
                  status === 'done'
                    ? 'rgba(63,185,80,0.15)'
                    : status === 'active'
                      ? 'rgba(74,158,255,0.15)'
                      : 'rgba(139,148,158,0.08)'
                }
                stroke={
                  status === 'done'
                    ? '#3fb950'
                    : status === 'active'
                      ? 'var(--sv-accent, #4a9eff)'
                      : 'var(--sv-border, #444)'
                }
                strokeWidth={status === 'pending' ? 1 : 2}
              />
              {/* Label */}
              <text
                x={x + nodeWidth / 2}
                y={y + nodeHeight / 2 + 4}
                textAnchor="middle"
                fontSize={11}
                fill={
                  status === 'pending' ? 'var(--sv-text-muted, #8b949e)' : 'var(--sv-text, #e6edf3)'
                }
              >
                {node.label.length > 12 ? `${node.label.slice(0, 11)}…` : node.label}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}
