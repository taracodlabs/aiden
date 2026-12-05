"use client"
import {
  useState, useEffect, useRef, useMemo, useCallback,
  createContext, useContext, Fragment,
  type Dispatch, type SetStateAction, type CSSProperties,
  type ReactNode, type RefObject, type ChangeEvent, type FormEvent,
} from 'react'
import { OnboardingModal } from '../components/OnboardingModal'
import { presentReadinessItem } from '../lib/readinessPresentation'
import { useReadinessSnapshot } from '../lib/useReadinessSnapshot'
import { ModelConnectionChoices } from '../components/ModelConnectionChoices'
import { McpSetupForm } from '../components/McpSetupForm'
import { searchProductFeatures } from '../../core/v4/product/featureCatalog'
import { modelConnectionKind, type ModelConnectionKind } from '../../core/v4/product/modelConnection'
import { ConnectionsWorkspace } from '../components/ConnectionsWorkspace'
import { MessagingSetupPanel } from '../components/MessagingSetupPanel'
import { AccountSetupPanel } from '../components/AccountSetupPanel'
import { presentMcpConnection } from '../lib/connectionPresentation'
import { AutoModeButton } from '../components/AutoModeButton'
import { AppConnectionRequests } from '../components/AppConnectionRequests'
import { AppBrandIcon } from '../components/AppBrandIcon'
import { AidenMark } from '../components/AidenMark'
import PricingModal, { type CommercialWorkbenchStatus } from '../components/PricingModal'
import WorkflowView from '../components/WorkflowView'
import LiveExecutionTerminal from '../components/LiveExecutionTerminal'
import { SafeMarkdown } from '../components/SafeMarkdown'
import { ProductButton, StatusBadge } from '../components/ProductUI'
import { ProductIcon, type ProductIconName } from '../components/ProductIcon'
import { BrainExplorer } from '../components/BrainExplorer'
import { WorkflowOutline } from '../components/WorkflowOutline'
import { WorkflowCanvas } from '../components/WorkflowCanvas'
import { selectReasoningProfile } from '../lib/reasoningProfiles'
import { catalogApps, knowledgeScopeLabel } from '../lib/productExperience'
import * as aiden from '../lib/aidenClient'
import { routeConversationRequest } from '../lib/conversationRouting'
import { useTaskContinuation } from '../lib/useTaskContinuation'
import { PUBLIC_SPONSORS, SPONSOR_URL } from '../lib/publicSponsors'
import {
  artifactPresentationForMime,
  codingReconciliationNeedsAttention,
  conversationForExactRun,
  mergeLiveActivity,
  pendingApprovalCards,
  pendingApprovalsForProjection,
  selectChatLiveActivity,
  shouldShowChatTelemetry,
  summarizeCompletedActivity,
  type LiveActivityItem,
} from '../lib/workbenchUx'
import {
  WorkbenchController,
  emptySelection,
  foregroundExecutionCount,
  isForegroundExecutionStatus,
  normalizeActiveJobStatus,
  shouldAttachAdmission,
  selectionFromSearch,
  selectionToSearch,
  type ActiveJobView,
  type WorkbenchSelection,
} from '../lib/workbenchController'
import {
  groupActiveWork,
  groupDurableHistory,
  presentAssistantContent,
  presentApproval,
  presentAutomationOccurrence,
  presentResult,
  presentRuntimeDetail,
  presentRuntimeStatus,
  projectTerminalActiveJob,
  projectAttentionItems,
  projectSemanticProgress,
} from '../lib/workbenchPresentation'
import {
  chooseLiveExecutionSurface,
  liveExecutionAutoOpenKey,
  shouldAutoOpenLiveExecution,
  type LiveExecutionSelection,
} from '../lib/liveExecutionUx'
import {
  applyWorkbenchDestination,
  applyWorkbenchSelection,
  parseWorkbenchDestination,
  type WorkbenchDestination,
} from '../lib/workbenchNavigation'
import {
  APPEARANCE_OPTIONS,
  AUTOMATION_TEMPLATES,
  artifactMeta,
  artifactUnavailableMessage,
  buildSanitizedDiagnosticSummary,
  detectWorkbenchLocale,
  normalizeAppearance,
  normalizeDensity,
  presentReadinessSummary,
  setupActivationInstruction,
  projectStarterActions,
  projectWorkbenchSkill,
  type WorkbenchAppearance,
  type WorkbenchDensity,
} from '../lib/workbenchProduct'
import { completedRunMessages, resolveWorkbenchOnboarding } from '../lib/completedRunRecovery'

// ── Types ─────────────────────────────────────────────────────

type UIMode   = 'focus' | 'execution' | 'power' | 'watch'
type ExecMode = import('../lib/conversationRouting').ConversationMode
type MainView = import('../lib/workbenchNavigation').WorkbenchView

interface AutomationPattern {
  pattern:        string
  frequency:      number
  suggestion:     string
  automationGoal: string
}

interface Phase {
  name:   string
  index:  number
  total:  number
  steps:  { tool: string; status: 'pending' | 'running' | 'done' | 'failed'; duration?: number }[]
  status: 'pending' | 'running' | 'done'
}

interface Message {
  id:             string
  role:           'user' | 'assistant'
  content:        string
  provider?:      string
  timestamp:      number
  phases?:        Phase[]
  isStreaming?:   boolean
  isBriefing?:    boolean
  briefingLabel?: string
  attachments?:   aiden.WorkbenchAttachment[]
}

interface Conversation {
  id:        string
  title:     string
  timestamp: number
  messages:  Message[]
  channels?: string[]   // channels that participated (cross-channel sessions)
  depth?:    number     // compression lineage depth (0 = original)
  sessionId?: string
  jobId?: string
  attemptId?: string
  runId?: number
  status?: string
}

interface ActivityLog {
  time:      string
  icon:      string
  agent:     string
  message:   string
  style?:    'ok' | 'err' | 'active' | 'default'
  rawTool?:  string
  rawInput?: Record<string, any>
}

// ── Activity view ─────────────────────────────────────────────
// Tool calls + verified/unverified verdicts live here, OUT of the chat
// conversation. The chat shows the written reply; this shows what ran to
// produce it. Fed from the v4 event stream (see lib/aidenClient.ts).
function ActivityView({ logs, jobId, attemptId, runId, onContinued, onRetried }: {
  logs: ActivityLog[]
  jobId: string | null
  attemptId: string | null
  runId: number | null
  onContinued?: (jobId: string, attemptId: string, runId: number) => void
  onRetried?: (jobId: string, attemptId: string, runId: number, sessionId: string | null) => void
}) {
  const {
    activeJobs, selectActiveJob, presence, presenceBriefing, refreshPresence, sessionId,
    setMainView, setSettingsOpen, setSettingsTab, openWorkbenchDestination,
  } = useDevOS()
  const [projection, setProjection] = useState<aiden.WorkbenchRunProjection | null>(null)
  const [continuity, setContinuity] = useState<aiden.ContinuityCheckpointView | null>(null)
  const [continueResult, setContinueResult] = useState<{ pending: boolean; accepted?: boolean; reason?: string }>({ pending: false })
  const [retryResult, setRetryResult] = useState<{ pending: boolean; accepted?: boolean; reason?: string }>({ pending: false })
  const continueKeys = useRef<Record<string, string>>({})
  const retryInFlightRef = useRef(false)
  const retryRequestRef = useRef<{ scope: string; key: string } | null>(null)
  const [projectionRevision, setProjectionRevision] = useState(0)
  useEffect(() => aiden.subscribeModelSelection(() => setProjectionRevision((revision) => revision + 1)), [])
  const [presenceReasons, setPresenceReasons] = useState<Record<string, string>>({})
  const [presenceProposals, setPresenceProposals] = useState<Record<string, aiden.WorkbenchProposedJob>>({})
  useEffect(() => {
    let current = true
    void aiden.loadPresenceProposals()
      .then((proposals) => {
        if (!current) return
        setPresenceProposals(Object.fromEntries(proposals.map((proposal) => [proposal.itemId, proposal])))
      })
      .catch(() => { /* keep Presence usable if proposal projection is temporarily unavailable */ })
    return () => { current = false }
  }, [presence])
  const pendingApprovals = pendingApprovalCards(projection?.approvals ?? [])
  const activeWorkItems = useMemo(() => {
    if (!projection?.receipt.terminal || !projection.identity.jobId) return activeJobs
    if (activeJobs.some((job) => job.jobId === projection.identity.jobId)) return activeJobs
    return [...activeJobs, projectTerminalActiveJob(projection)]
  }, [activeJobs, projection])
  const workGroups = groupActiveWork(activeWorkItems)
  const fallbackAttention = projectAttentionItems({ jobs: activeJobs, approvals: pendingApprovals })
  const attentionItems = presence?.enabled ? presence.needsYou : fallbackAttention
  const presenceJobIds = new Set([
    ...(presence?.needsYou ?? []), ...(presence?.reviewWhenReady ?? []), ...(presence?.recentlyResolved ?? []),
  ].flatMap((item) => item.jobId ? [item.jobId] : []))
  const visibleWorkGroups = ([
    ['Needs you', presence?.enabled ? workGroups.needsYou.filter((job) => !presenceJobIds.has(job.jobId)) : workGroups.needsYou],
    ['Running', workGroups.running],
    ['Ready for review', presence?.enabled ? workGroups.readyForReview.filter((job) => !presenceJobIds.has(job.jobId)) : workGroups.readyForReview],
    ['Recently completed', presence?.enabled ? workGroups.recentlyCompleted.filter((job) => !presenceJobIds.has(job.jobId)) : workGroups.recentlyCompleted],
  ] as const).filter(([, jobs], index) => jobs.length > 0 || index === 1)
  const projectedEvidenceCount = (projection?.evidence?.length ?? 0)
    || (projection?.childContractEvidence?.handles.length ?? 0)
  const result = projection?.receipt.terminal ? presentResult({
    status: projection.receipt.status,
    summary: projection.receipt.summary,
    verdict: projection.receipt.verdict?.verdict,
    evidenceCount: projectedEvidenceCount,
  }) : null
  const retryEligible = projection?.receipt.terminal === true
    && ['cancelled', 'failed', 'dead_letter', 'verification_failed'].includes(projection.receipt.status)
  const originalRetryBinding = projection?.modelBinding ?? null
  const selectedRetryBinding = projection?.selectedModelBinding ?? null
  const selectedModelDiffers = Boolean(
    originalRetryBinding && selectedRetryBinding
    && (
      originalRetryBinding.provider !== selectedRetryBinding.provider
      || originalRetryBinding.model !== selectedRetryBinding.model
    ),
  )
  const startRetry = (choice: 'original' | 'selected') => {
    if (!projection || retryInFlightRef.current) return
    const modelOverride = choice === 'selected' && selectedModelDiffers && selectedRetryBinding
      ? { provider: selectedRetryBinding.provider, model: selectedRetryBinding.model }
      : undefined
    const scope = choice === 'selected' && modelOverride
      ? `retry:${projection.identity.jobId}:selected:${modelOverride.provider}:${modelOverride.model}`
      : `retry:${projection.identity.jobId}:original`
    const key = retryRequestRef.current?.scope === scope
      ? retryRequestRef.current.key
      : aiden.createRetryIdempotencyKey(projection.identity.jobId, choice, modelOverride)
    retryRequestRef.current = { scope, key }
    retryInFlightRef.current = true
    setRetryResult({ pending: true })
    void aiden.retryTask(projection.identity.runId, key, modelOverride)
      .then((next) => {
        retryInFlightRef.current = false
        retryRequestRef.current = null
        setRetryResult({ pending: false, accepted: true })
        aiden.persistRunHandle({
          admission: {
            accepted: true,
            duplicate: next.duplicate,
            jobId: next.jobId,
            attemptId: next.attemptId,
            runId: next.runId,
          },
          lastEventId: 0,
        })
        onRetried?.(next.jobId, next.attemptId, next.runId, projection.identity.sessionId ?? null)
        setProjectionRevision((value) => value + 1)
      })
      .catch((error) => {
        retryInFlightRef.current = false
        setRetryResult({
          pending: false,
          accepted: false,
          reason: error instanceof Error ? error.message : String(error),
        })
      })
  }
  useEffect(() => {
    let current = true
    if (!jobId || !attemptId || runId === null) { setProjection(null); setContinuity(null); return () => { current = false } }
    const refresh = () => Promise.all([aiden.loadRunProjection(jobId, attemptId, runId), aiden.loadContinuity(jobId)])
      .then(([nextProjection, nextContinuity]) => {
        if (current) { setProjection(nextProjection); setContinuity(nextContinuity) }
      })
      .catch(() => { /* the event stream remains usable if projection refresh fails */ })
    void refresh()
    const poll = projection?.receipt.terminal ? null : window.setInterval(() => { void refresh() }, 1_000)
    return () => {
      current = false
      if (poll !== null) window.clearInterval(poll)
    }
  }, [jobId, attemptId, runId, logs.length, projectionRevision, projection?.receipt.terminal])
  const color = (s?: string) =>
    s === 'ok' ? 'var(--green)' : s === 'err' ? 'var(--red)' : s === 'active' ? 'var(--orange)' : 'var(--muted3)'
  return (
    <div className="active-work-view">
      <header className="active-work-header">
        <div><span className="eyebrow">Your work</span><h1>Active Work</h1><p>See what needs you, what is running, and what is ready to review.</p></div>
        {attentionItems.length > 0 && <span className="attention-count">{attentionItems.length} {attentionItems.length === 1 ? 'needs' : 'need'} you</span>}
      </header>
      {presence?.enabled && (
        <div className="presence-board" aria-label="Agentic Presence">
          {presenceBriefing && presenceBriefing.items.length > 0 && (
            <div className="presence-briefing">
              <span className="eyebrow">Since you were away</span>
              <strong>{presenceBriefing.items.length} meaningful {presenceBriefing.items.length === 1 ? 'change' : 'changes'}</strong>
              <span>Current durable state only; stale blockers are omitted.</span>
              <div className="presence-briefing-groups" aria-label="Briefing categories">
                {([['Changed', presenceBriefing.groups.changed], ['Resolved', presenceBriefing.groups.resolved],
                  ['Blocked', presenceBriefing.groups.blocked], ['Ready', presenceBriefing.groups.ready],
                  ['Next', presenceBriefing.groups.next]] as const).map(([label, items]) => items.length > 0 && (
                  <span key={label}><b>{label.toUpperCase()}</b>{items.length}</span>
                ))}
              </div>
            </div>
          )}
          {([
            ['Needs you', presence.needsYou],
            ['Review when ready', presence.reviewWhenReady],
            ['Recently resolved', presence.recentlyResolved],
          ] as const).map(([label, items]) => items.length > 0 && (
            <section className="presence-group" key={label}>
              <h2>{label}<span>{items.length}</span></h2>
              <div className="presence-list">
                {items.map((item) => {
                  const proposal = presenceProposals[item.id]
                  return (
                    <article className={`presence-item priority-${item.priority >= 90 ? 'critical' : item.priority >= 70 ? 'attention' : 'review'}`} key={item.id}>
                      <div className="presence-item-copy">
                        <strong>{item.title}</strong>
                        <p>{item.summary}</p>
                        <small>{item.reasonCode.replace(/_/g, ' ')} · updated {new Date(item.lastObservedAt).toLocaleString()}</small>
                        {presenceReasons[item.id] && <div className="presence-reason"><b>Why shown</b>{presenceReasons[item.id]}</div>}
                        {proposal && (
                          <div className="presence-proposal">
                            <b>Proposed task</b>
                            <span>{proposal.goal}</span>
                            <small>{proposal.state === 'proposed' ? 'No Job exists until you accept.' : proposal.state.replace(/_/g, ' ')}</small>
                          </div>
                        )}
                      </div>
                      {item.state === 'active' && (
                        <div className="presence-actions">
                          {item.jobId && activeJobs.some((job) => job.jobId === item.jobId) && (
                            <button type="button" onClick={() => selectActiveJob(activeJobs.find((job) => job.jobId === item.jobId)!)}>
                              {item.recommendedAction || 'Open source'}
                            </button>
                          )}
                          {!item.jobId && item.recommendedAction && (
                            <button type="button" onClick={() => {
                              if (item.sourceKind === 'connected_account') openWorkbenchDestination({ view: 'apps' })
                              else if (item.sourceKind === 'automation') openWorkbenchDestination({ view: 'automations' })
                              else {
                                setSettingsTab('readiness')
                                setSettingsOpen(true)
                              }
                            }}>{item.recommendedAction}</button>
                          )}
                          <button type="button" onClick={() => {
                            void aiden.explainPresenceItem(item.id)
                              .then((explanation) => setPresenceReasons((current) => ({ ...current, [item.id]: explanation.reason })))
                          }}>Why shown</button>
                          {item.category === 'next_action' && !proposal && (
                            <button type="button" onClick={() => {
                              void aiden.proposePresenceJob(item.id, item.summary, item.title)
                                .then((next) => setPresenceProposals((current) => ({ ...current, [item.id]: next })))
                            }}>Propose task</button>
                          )}
                          {proposal?.state === 'proposed' && (
                            <button type="button" className="is-primary" onClick={() => {
                              void aiden.acceptPresenceProposal(proposal.id, proposal.version, sessionId)
                                .then((next) => {
                                  setPresenceProposals((current) => ({ ...current, [item.id]: next }))
                                  return refreshPresence()
                                })
                            }}>Accept proposed task</button>
                          )}
                          <button type="button" onClick={() => {
                            void aiden.snoozePresenceItem(item.id, item.version, Date.now() + 3_600_000).then(refreshPresence)
                          }}>Snooze 1h</button>
                          <button type="button" onClick={() => {
                            void aiden.dismissPresenceItem(item.id, item.version).then(refreshPresence)
                          }}>Dismiss</button>
                        </div>
                      )}
                    </article>
                  )
                })}
              </div>
            </section>
          ))}
        </div>
      )}
      <div className="active-work-groups">
        {visibleWorkGroups.map(([label, jobs]) => (
          <section className="work-group" key={label}>
            <h2>{label}<span>{jobs.length}</span></h2>
            {jobs.length === 0 ? <p className="work-group-empty">Nothing here</p> : jobs.map((job) => {
              const state = presentRuntimeStatus(job.status)
              return (
                <button type="button" className={`work-item tone-${state.tone}`} key={job.jobId} onClick={() => selectActiveJob(job)}>
                  <span className="work-item-copy"><strong>{job.title || 'Untitled work'}</strong><small>{presentRuntimeDetail(job.statusDetail, job.status)}</small></span>
                  <span className="work-item-state">{state.label}</span>
                </button>
              )
            })}
          </section>
        ))}
      </div>
      {result && (
        <article className={`result-card tone-${result.tone}`}>
          <div><span className="eyebrow">Result</span><h2>{result.title}</h2></div>
          <p>{result.summary}</p>
          {retryEligible && projection && (
            <div className="result-actions">
              <button type="button" disabled={retryResult.pending} onClick={() => startRetry('original')}>
                <span>{retryResult.pending ? 'Retrying as new work…' : selectedModelDiffers ? 'Retry with original model' : 'Retry'}</span>
                {originalRetryBinding && <small>{originalRetryBinding.provider} / {originalRetryBinding.model}</small>}
              </button>
              {selectedModelDiffers && selectedRetryBinding && (
                <button type="button" disabled={retryResult.pending} onClick={() => startRetry('selected')}>
                  <span>{retryResult.pending ? 'Retrying as new work…' : 'Retry with selected model'}</span>
                  <small>{selectedRetryBinding.provider} / {selectedRetryBinding.model}</small>
                </button>
              )}
              {retryResult.reason && <span role="alert">{retryResult.reason}</span>}
            </div>
          )}
          <details><summary>{result.proofLabel}</summary><p>Open durable details below to inspect the recorded Evidence, Verification, and exact execution identity.</p></details>
        </article>
      )}
      {projection?.job?.retryOfJobId && <p className="retry-lineage-label">Retried from previous run</p>}
      {projection && (
        <details className="work-details">
          <summary>Selected work details</summary>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, color: 'var(--text2)', fontSize: 13 }}>
            <strong>Durable details</strong>
            <span style={{ color: 'var(--muted2)' }}>{presentRuntimeStatus(projection.job?.status ?? projection.receipt.status).label}</span>
          </div>
          <div style={{ marginTop: 7, color: 'var(--muted3)', fontSize: 12, fontFamily: 'var(--mono)' }}>
            {projection.identity.jobId} · {projection.identity.attemptId} · generation {projection.identity.generation ?? 0} · run {projection.identity.runId}
          </div>
          <div style={{ marginTop: 8, display: 'flex', flexWrap: 'wrap', gap: 10, color: 'var(--muted3)', fontSize: 12 }}>
            {projection.modelBinding && <span>Model: {projection.modelBinding.provider} / {projection.modelBinding.model}</span>}
            <span>Timeline: {projection.timeline?.length ?? 0}</span>
            <span>Worker Tree: {projection.workers?.length ?? 0}</span>
            <span>Pending Approvals: {pendingApprovals.length}</span>
            <span>Evidence: {projectedEvidenceCount}</span>
          </div>
          <section aria-label="Context selected for this work">
            <strong>Context selected for this work</strong>
            <p>Context is a historical aid, never execution authority.</p>
            {(projection.timeline ?? []).some(event => event.type === 'learning.context_selected')
              ? (projection.timeline ?? []).filter(event => event.type === 'learning.context_selected').map(event => (
                <div key={event.eventId}>{Array.isArray(event.payload?.entries) && event.payload.entries.map((value, index) => {
                  const item = value as { entryId?: string; version?: number }
                  return typeof item?.entryId === 'string' ? <button type="button" key={`${item.entryId}:${index}`} onClick={() => {
                    openWorkbenchDestination({ view: 'brain', contextEntryId: item.entryId })
                  }}>{item.entryId} · version {item.version}</button> : null
                })}</div>
              )) : <p>No context-selection record is available for this run.</p>}
          </section>
          {projection.childContractEvidence && (
            <section className="required-child-runs" aria-label="Child Evidence">
              <strong>{projection.childContractEvidence.required ? 'Required child Evidence' : 'Child Evidence'}</strong>
              <article className="required-child-run">
                <div>
                  <span>Parent relationship: {projection.childContractEvidence.required ? 'required' : 'optional'}</span>
                  <small>
                    Verification: {projection.childContractEvidence.verification === 'verified'
                      ? 'Verified'
                      : projection.childContractEvidence.verification.replaceAll('_', ' ')}
                    {' · '}Parent: {projection.childContractEvidence.parentJobId}
                  </small>
                </div>
                {projection.childContractEvidence.handles.map((handle, index) => (
                  <div key={`${handle.kind}:${handle.value}:${index}`}>
                    <span>{handle.tool ? `${handle.tool} · ` : ''}{handle.value}</span>
                    <small>
                      {handle.kind}
                      {handle.code ? ` · ${handle.code}` : ''}
                      {handle.verified === true ? ' · verified' : handle.verified === false ? ' · not verified' : ''}
                    </small>
                  </div>
                ))}
              </article>
            </section>
          )}
          {(projection.workers?.length ?? 0) > 0 && (
            <section className="required-child-runs" aria-label="Required child runs">
              <strong>Required child runs</strong>
              {projection.workers!.map((child) => (
                <article key={child.childJobId} className="required-child-run">
                  <div>
                    <span>{child.title}</span>
                    <small>
                      {presentRuntimeStatus(child.status).label}
                      {' · '}{child.verification === 'verified' ? 'Verified' : child.verification.replaceAll('_', ' ')}
                      {' · '}{child.evidenceCount} {child.evidenceCount === 1 ? 'Evidence item' : 'Evidence items'}
                      {' · '}{child.cleanupState.replaceAll('_', ' ')}
                    </small>
                  </div>
                  {child.attemptId && child.runId !== null && (
                    <button type="button" onClick={() => selectActiveJob({
                      sessionId: child.sessionId,
                      jobId: child.childJobId,
                      attemptId: child.attemptId,
                      runId: child.runId,
                      status: child.endedAt === null ? normalizeActiveJobStatus(child.status) : 'terminal',
                      updatedAt: child.endedAt ?? child.startedAt ?? 0,
                      title: child.title,
                      statusDetail: `${child.verification} · parent ${child.parentJobId}`,
                    })}>Open details</button>
                  )}
                  <details>
                    <summary>Relationship and evidence</summary>
                    <span>Parent relationship: {child.required ? 'required' : 'optional'} · {child.parentJobId}</span>
                    <span>Verification: {child.verification} · Evidence: {child.evidenceCount} · Cleanup: {child.cleanupState}</span>
                  </details>
                </article>
              ))}
            </section>
          )}
          {pendingApprovals.map((approval) => (
            <div key={approval.approvalId} style={{ marginTop: 8, color: 'var(--orange)', fontSize: 11, fontFamily: 'var(--mono)' }}>
              Approval pending · {approval.toolName} · {approval.approvalId}
            </div>
          ))}
          <div style={{ marginTop: 8, color: 'var(--muted3)', fontSize: 12 }}>
            <strong style={{ color: 'var(--text2)' }}>
              {projection.receipt.verdict ? 'Verification / Proof' : projection.childContractEvidence ? 'Child Verification' : 'Verification / Proof'}
            </strong>
            {' · '}{projection.receipt.verdict?.verdict ?? projection.childContractEvidence?.verification ?? 'not yet verified'}
          </div>
          {projection.receipt.terminal && (
            <div style={{ marginTop: 8, color: 'var(--text2)', fontSize: 12 }}>
              <strong>Canonical Result Receipt</strong> · {projection.receipt.summary ?? projection.receipt.status}
            </div>
          )}
          {continuity && (
            <div style={{ marginTop: 10, paddingTop: 10, borderTop: '1px solid var(--border)', color: 'var(--text2)', fontSize: 12 }}>
              <strong>Continuity / Continue</strong> · Recovery Reason: {continuity.reason}
              {continuity.blockers.length > 0 && (
                <div style={{ marginTop: 5, color: 'var(--red)' }}>Blocked: {continuity.blockers.join(' · ')}</div>
              )}
              {continuity.proposedNext.length > 0 && (
                <div style={{ marginTop: 5, color: 'var(--muted3)' }}>Next: {continuity.proposedNext.join(' · ')}</div>
              )}
              {!projection.receipt.terminal && projection.receipt.status === 'paused' && (
                <button
                  type="button"
                  disabled={continueResult.pending || continuity.validity !== 'current' || continuity.blockers.length > 0}
                  onClick={() => {
                    const key = continueKeys.current[continuity.checkpointId]
                      ?? `workbench-continue:${continuity.checkpointId}:${Date.now()}`
                    continueKeys.current[continuity.checkpointId] = key
                    setContinueResult({ pending: true })
                    void aiden.continueTask(continuity.checkpointId, projection.identity.jobId, key)
                      .then((result) => {
                        setContinueResult({ pending: false, accepted: result.accepted, reason: result.reason ?? result.decision })
                        if (result.accepted && result.attemptId && result.runId !== undefined) {
                          aiden.persistRunHandle({
                            admission: {
                              accepted: true,
                              jobId: projection.identity.jobId,
                              attemptId: result.attemptId,
                              runId: result.runId,
                              duplicate: result.decision === 'already_applied',
                            },
                            lastEventId: 0,
                          })
                          onContinued?.(projection.identity.jobId, result.attemptId, result.runId)
                          setProjectionRevision((value) => value + 1)
                        }
                      })
                      .catch((error) => setContinueResult({ pending: false, accepted: false, reason: error instanceof Error ? error.message : String(error) }))
                  }}
                  style={{ marginTop: 8 }}
                >
                  {continueResult.pending ? 'Checking durable state…' : 'Continue safely'}
                </button>
              )}
              {continueResult.reason && (
                <div style={{ marginTop: 5, color: continueResult.accepted ? 'var(--green)' : 'var(--red)' }}>
                  {continueResult.reason}
                </div>
              )}
            </div>
          )}
        </details>
      )}
      {(logs.length > 0 || (projection?.timeline?.length ?? 0) > 0) && (
        <details className="work-details activity-details">
          <summary>Detailed activity</summary>
          {logs.length === 0 ? (
            <p>Durable timeline restored · {projection?.timeline?.length ?? 0} ordered events</p>
          ) : (
            <div className="activity-detail-list">
              {logs.map((l, i) => (
                <div key={i} className="activity-detail-row">
                  <span style={{ color: color(l.style), textAlign: 'center', fontWeight: 700 }}>{l.icon}</span>
                  <span>{l.message}</span>
                  <time>{l.time}</time>
                </div>
              ))}
            </div>
          )}
        </details>
      )}
    </div>
  )
}

interface MiniPromptConfig { type: 'websearch' | 'research' | 'stocks'; placeholder: string }

type MenuItem = {
  id: string
  icon: ProductIconName
  label: string
  description: string
  available: boolean
  action: () => void
}

// ── Provider metadata ─────────────────────────────────────────

const PROVIDER_INFO: Record<string, {
  label: string; color: string; freeUrl: string; defaultModel: string; models: string[]
}> = {
  groq:       { label: 'Groq',       color: '#f55036', freeUrl: 'https://console.groq.com',                   defaultModel: 'llama-3.3-70b-versatile',           models: ['llama-3.3-70b-versatile', 'llama-3.1-70b-versatile', 'mixtral-8x7b-32768', 'gemma2-9b-it'] },
  gemini:     { label: 'Gemini',     color: '#4285f4', freeUrl: 'https://aistudio.google.com/app/apikey',     defaultModel: 'gemini-1.5-flash',                  models: ['gemini-1.5-flash', 'gemini-1.5-pro', 'gemini-2.0-flash-exp'] },
  openrouter: { label: 'OpenRouter', color: '#7c3aed', freeUrl: 'https://openrouter.ai/keys',                 defaultModel: 'meta-llama/llama-3.3-70b-instruct', models: ['meta-llama/llama-3.3-70b-instruct', 'google/gemini-flash-1.5', 'mistralai/mistral-7b-instruct:free'] },
  cerebras:   { label: 'Cerebras',   color: '#059669', freeUrl: 'https://cloud.cerebras.ai',                  defaultModel: 'llama3.1-8b',                       models: ['llama3.1-8b', 'llama3.3-70b'] },
  nvidia:     { label: 'NVIDIA NIM', color: '#76b900', freeUrl: 'https://build.nvidia.com/explore/discover',  defaultModel: 'meta/llama-3.3-70b-instruct',       models: ['meta/llama-3.3-70b-instruct', 'meta/llama-3.1-405b-instruct'] },
}

// ── Context ───────────────────────────────────────────────────

interface DevOSCtxType {
  // UI mode
  uiMode:         UIMode
  setUIMode:      (m: UIMode | ((prev: UIMode) => UIMode)) => void
  execMode:       ExecMode
  setExecMode:    (m: ExecMode) => void
  draftReady:     boolean
  historyOpen:    boolean
  setHistoryOpen: (v: boolean | ((prev: boolean) => boolean)) => void
  liveViewOpen:   boolean
  setLiveViewOpen:(v: boolean | ((prev: boolean) => boolean)) => void
  collapseLiveExecution: () => void
  reopenLiveExecution: () => void
  activityOpen:   boolean
  setActivityOpen:(v: boolean | ((prev: boolean) => boolean)) => void
  settingsOpen:   boolean
  setSettingsOpen:(v: boolean) => void
  settingsTab:    string
  setSettingsTab: (v: string) => void
  mainView:       MainView
  setMainView:    Dispatch<SetStateAction<MainView>>
  openWorkbenchDestination: (destination: WorkbenchDestination) => void
  resumeOnboarding: () => void
  appearance:     WorkbenchAppearance
  setAppearance:  Dispatch<SetStateAction<WorkbenchAppearance>>
  density:        WorkbenchDensity
  setDensity:     Dispatch<SetStateAction<WorkbenchDensity>>
  // Execution
  isExecuting:    boolean
  isStreaming:    boolean
  thinking:       { stage: string; message: string; tool?: string } | null
  budget:         { current: number; max: number; remaining: number } | null
  activeModel:    string
  activeProvider: string
  runtimeConnection: 'connected' | 'reconnecting' | 'unavailable'
  runtimeVersion: string
  runtimeEdition: 'community' | 'pro' | 'team' | 'enterprise'
  executionAvailable: boolean
  executionQueue: { pending: number; claimed: number; inflight: number; workerCount: number }
  workbenchReadOnly: boolean
  runProjection: aiden.WorkbenchRunProjection | null
  runArtifacts: aiden.WorkbenchArtifact[]
  capabilities: aiden.WorkbenchCapabilities | null
  browserSession: aiden.WorkbenchBrowserSession | null
  controlBrowser: (action: 'take' | 'return' | 'clear') => Promise<void>
  liveExecution: aiden.WorkbenchLiveExecutionProjection | null
  liveExecutionSelection: LiveExecutionSelection
  selectLiveExecutionSurface: (surfaceId: string) => void
  toggleLiveExecutionPin: () => void
  selectedContext: WorkbenchSelection
  activeJobs: ReturnType<WorkbenchController['active']>
  presence: aiden.WorkbenchPresenceSnapshot | null
  presenceBriefing: aiden.WorkbenchPresenceBriefing | null
  refreshPresence: () => Promise<void>
  controllerRevision: number
  // Messages / conversations
  messages:       Message[]
  setMessages:    Dispatch<SetStateAction<Message[]>>
  conversations:  Conversation[]
  setConversations: Dispatch<SetStateAction<Conversation[]>>
  currentConvId:  string
  input:          string
  setInput:       (v: string) => void
  // Activity
  activityLogs:    ActivityLog[]
  setActivityLogs: Dispatch<SetStateAction<ActivityLog[]>>
  liveActivity: LiveActivityItem[]
  // Screenshot
  screenshot:     string | null
  setScreenshot:  Dispatch<SetStateAction<string | null>>
  // Session
  sessionId:      string
  // Live view data
  systemStats:    any
  recentTasks:    any[]
  // Plus menu
  plusMenuOpen:    boolean
  setPlusMenuOpen: (v: boolean) => void
  activeSubmenu:   string | null
  setActiveSubmenu:(v: string | null) => void
  channelStatuses: Record<string, boolean>
  channelModal:    string | null
  setChannelModal: (v: string | null) => void
  miniPrompt:      MiniPromptConfig | null
  setMiniPrompt:   (v: MiniPromptConfig | null) => void
  miniPromptValue: string
  setMiniPromptValue:(v: string) => void
  // Voice
  voiceStatus:    { stt: boolean; tts: boolean }
  isRecording:    boolean
  ttsEnabled:     boolean
  setTtsEnabled:  (v: boolean) => void
  recordingTimer: number
  startRecording: () => void
  // Handlers
  sendMessage:     (text?: string) => void
  stopExecution:   () => void
  takeScreenshot:  () => void
  submitMiniPrompt:() => void
  startNewChat:   () => void
  loadConversation: (id: string) => void
  selectActiveJob: (job: ReturnType<WorkbenchController['active']>[number]) => void
  handleQuickUpload: (e: ChangeEvent<HTMLInputElement>) => void
  addAttachmentFiles: (files: readonly File[]) => Promise<void>
  attachments: aiden.WorkbenchAttachment[]
  removeAttachment: (id: string) => void
  refreshProjection: () => void
  clearCurrentView: () => void
  // Refs
  inputRef:       RefObject<HTMLTextAreaElement>
  kbInputRef:     RefObject<HTMLInputElement>
  messagesEndRef: RefObject<HTMLDivElement>
  logsEndRef:     RefObject<HTMLDivElement>
  // API Keys (settings)
  providers:      any[]
  routing:        any
  addingProvider: string | null
  setAddingProvider: (v: string | null) => void
  providerKeys:   Record<string, string>
  setProviderKeys:(v: SetStateAction<Record<string, string>>) => void
  providerModels: Record<string, string>
  setProviderModels:(v: SetStateAction<Record<string, string>>) => void
  savingKey:      boolean
  saveKey:        (providerID: string) => void
  toggleProvider: (name: string, enabled: boolean) => void
  deleteProvider: (name: string) => void
  resetLimits:    () => void
  // Knowledge base (settings)
  knowledgeFiles:    any[]
  knowledgeStats:    any
  uploadingFile:     boolean
  uploadCategory:    string
  setUploadCategory: (v: string) => void
  knowledgeInputRef: RefObject<HTMLInputElement>
  handleKnowledgeUpload: (e: ChangeEvent<HTMLInputElement>) => void
  handleKnowledgeDelete: (id: string) => void
  // License / Pro
  pricingOpen:    boolean
  setPricingOpen: (v: boolean) => void
  licenseStatus:  CommercialWorkbenchStatus
  licenseKey:     string
  setLicenseKey:  (v: string) => void
  activatingKey:  boolean
  licenseMsg:     { type: 'success' | 'error'; text: string } | null
  setLicenseMsg:  (v: { type: 'success' | 'error'; text: string } | null) => void
  validateKey:    (key: string) => Promise<{ success: boolean; error?: string }>
  refreshCommercialStatus: () => Promise<{ success: boolean; error?: string }>
  // Update banner
  updateBanner:    { version: string; url: string } | null
  setUpdateBanner: (v: { version: string; url: string } | null) => void
}

const DevOSCtx = createContext<DevOSCtxType>(null!)
function useDevOS() { return useContext(DevOSCtx) }

// ── Style constants ───────────────────────────────────────────

const codeStyle: CSSProperties = {
  background: 'var(--bg3)', border: '1px solid var(--border)',
  borderRadius: 3, padding: '1px 6px',
  fontFamily: 'var(--mono)', fontSize: 11, color: 'var(--text)',
}
const settingsTextStyle: CSSProperties = {
  fontSize: 12, color: 'var(--muted2)',
  fontFamily: 'var(--mono)', lineHeight: 1.7,
}

// ── UpgradeToast ─────────────────────────────────────────────
// Sprint 19: shown when a free tier limit is hit (403 + upgrade: true)

function UpgradeToast({
  message,
  action,
  onAction,
  onDismiss,
}: {
  message:   string
  action:    string
  onAction:  () => void
  onDismiss: () => void
}) {
  return (
    <div style={{
      position:    'fixed',
      bottom:      20,
      right:       20,
      zIndex:      9000,
      background:  'var(--bg2)',
      border:      '1px solid rgba(167,139,250,0.4)',
      borderRadius: 10,
      padding:     '12px 16px',
      display:     'flex',
      alignItems:  'center',
      gap:         12,
      maxWidth:    380,
      boxShadow:   '0 8px 32px rgba(0,0,0,0.5)',
      animation:   'fadeInUp 0.25s ease-out',
      fontFamily:  'var(--mono)',
    }}>
      <span style={{ fontSize: 18 }}>🔒</span>
      <span style={{ flex: 1, fontSize: 11, color: 'var(--text)', lineHeight: 1.5 }}>{message}</span>
      <button
        onClick={() => { onAction(); onDismiss() }}
        style={{
          background:   'linear-gradient(135deg,#7c3aed,#a855f7)',
          border:       'none',
          borderRadius:  6,
          color:        '#fff',
          fontSize:     10,
          fontWeight:   700,
          padding:      '5px 12px',
          cursor:       'pointer',
          whiteSpace:   'nowrap',
          fontFamily:   'var(--mono)',
        }}
      >{action}</button>
      <button
        onClick={onDismiss}
        style={{
          background: 'none', border: 'none',
          color: 'var(--muted)', cursor: 'pointer',
          fontSize: 14, padding: '0 2px', lineHeight: 1,
        }}
      >✕</button>
    </div>
  )
}

// ── PatternSuggestionBanner ───────────────────────────────────
// Shown when the cognition engine detects a repetitive pattern.
// Offers a one-click "Set it up" that creates a scheduled task.

function PatternSuggestionBanner({
  pattern,
  onDismiss,
  onSetup,
  onUpgrade,
}: {
  pattern:    AutomationPattern
  onDismiss:  () => void
  onSetup:    (goal: string) => void
  onUpgrade?: (message: string) => void
}) {
  const [setting, setSetting] = useState(false)
  const [done,    setDone]    = useState(false)

  const handleSetup = async () => {
    setSetting(true)
    try {
      const r = await fetch('/api/scheduler/tasks', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({
          description: `Auto: ${pattern.pattern.replace(/_/g, ' ')}`,
          schedule:    pattern.automationGoal.match(/every [^,]+/i)?.[0] ?? 'daily at 8am',
          goal:        pattern.automationGoal,
        }),
      })
      // Sprint 19: handle free tier limit
      if (r.status === 403) {
        const d = await r.json() as any
        if (d.upgrade && onUpgrade) { onUpgrade(d.message); onDismiss(); return }
      }
      setDone(true)
      setTimeout(onDismiss, 2000)
    } catch {
      setSetting(false)
    }
  }

  return (
    <div style={{
      position:       'fixed',
      bottom:         52,
      left:           '50%',
      transform:      'translateX(-50%)',
      zIndex:         200,
      background:     'var(--bg2)',
      border:         '1px solid rgba(249,115,22,0.35)',
      borderRadius:   8,
      padding:        '10px 14px',
      display:        'flex',
      alignItems:     'center',
      gap:            10,
      maxWidth:       560,
      width:          'calc(100vw - 40px)',
      boxShadow:      '0 4px 24px rgba(0,0,0,0.4)',
      animation:      'fadeInUp 0.3s ease-out',
      fontFamily:     'var(--mono)',
    }}>
      <span style={{ fontSize: 16 }}>{'⚡'}</span>
      <span style={{ flex: 1, fontSize: 11, color: 'var(--text)', lineHeight: 1.5 }}>
        {done ? '✓ Scheduled! Aiden will handle this automatically.' : pattern.suggestion}
      </span>
      {!done && (
        <>
          <button
            onClick={handleSetup}
            disabled={setting}
            style={{
              background:   'rgba(249,115,22,0.15)',
              border:       '1px solid rgba(249,115,22,0.4)',
              borderRadius:  4,
              color:        'var(--orange)',
              fontSize:     10,
              padding:      '4px 10px',
              cursor:       setting ? 'wait' : 'pointer',
              fontFamily:   'var(--mono)',
              whiteSpace:   'nowrap',
            }}
          >
            {setting ? 'Setting up…' : 'Set it up'}
          </button>
          <button
            onClick={onDismiss}
            style={{
              background: 'transparent',
              border:     'none',
              color:      'var(--muted)',
              cursor:     'pointer',
              fontSize:   14,
              padding:    '0 2px',
            }}
            title="Dismiss"
          >
            {'×'}
          </button>
        </>
      )}
    </div>
  )
}

// ── NavBtn ────────────────────────────────────────────────────

function NavBtn({
  children, active, onClick, title,
}: {
  children: ReactNode
  active?:  boolean
  onClick:  () => void
  title?:   string
}) {
  return (
    <button onClick={onClick} title={title} style={{
      width: 30, height: 30, borderRadius: 5,
      background: active ? 'rgba(249,115,22,0.12)' : 'transparent',
      border:     active ? '1px solid rgba(249,115,22,0.25)' : '1px solid transparent',
      color:      active ? 'var(--orange)' : 'var(--muted2)',
      cursor: 'pointer', fontSize: 13, transition: 'all 0.15s',
      display: 'flex', alignItems: 'center', justifyContent: 'center',
    }}>
      {children}
    </button>
  )
}

// ── ExportButton ──────────────────────────────────────────────

function ExportButton() {
  const [open, setOpen] = useState(false)
  const { messages, currentConvId } = useDevOS()

  const exportCurrentConversation = (format: 'md' | 'json') => {
    const content = format === 'json'
      ? JSON.stringify({ id: currentConvId || null, exportedAt: new Date().toISOString(), messages }, null, 2)
      : messages.map((message) => {
          const attachments = message.attachments?.length
            ? `\n\nAttachments: ${message.attachments.map((item) => item.name).join(', ')}`
            : ''
          return `## ${message.role === 'user' ? 'You' : 'Aiden'}\n\n${message.content}${attachments}`
        }).join('\n\n')
    const blob = new Blob([content], { type: format === 'json' ? 'application/json' : 'text/markdown' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = `aiden-conversation-${currentConvId || 'current'}.${format}`
    a.click()
    URL.revokeObjectURL(a.href)
    setOpen(false)
  }

  return (
    <div className="topbar-export" style={{ position: 'relative' }}>
      <button
        onClick={() => setOpen(v => !v)}
        title="Export conversation"
        style={{
          width: 30, height: 30, borderRadius: 5,
          background: 'transparent', border: '1px solid transparent',
          color: 'var(--muted2)', cursor: 'pointer', fontSize: 13,
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          transition: 'all 0.15s',
        }}
      >↓</button>
      {open && (
        <>
          <div onClick={() => setOpen(false)} style={{ position: 'fixed', inset: 0, zIndex: 49 }} />
          <div style={{
            position: 'absolute', top: '100%', right: 0, zIndex: 50,
            background: '#1a1a1a', border: '1px solid #333', borderRadius: 6,
            padding: 4, minWidth: 160, marginTop: 4,
          }}>
            {(['md', 'json'] as const).map(fmt => (
              <button key={fmt} onClick={() => exportCurrentConversation(fmt)} style={{
                display: 'block', width: '100%', textAlign: 'left',
                padding: '8px 12px', background: 'none', border: 'none',
                borderRadius: 4, color: '#ccc', cursor: 'pointer', fontSize: 13,
                fontFamily: 'var(--mono)',
              }}
              onMouseEnter={e => { (e.currentTarget as HTMLButtonElement).style.background = '#333'; (e.currentTarget as HTMLButtonElement).style.color = '#f97316' }}
              onMouseLeave={e => { (e.currentTarget as HTMLButtonElement).style.background = 'none';  (e.currentTarget as HTMLButtonElement).style.color = '#ccc' }}
              >
                Export as {fmt === 'md' ? 'Markdown' : 'JSON'}
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  )
}

// ── ChatMessage ───────────────────────────────────────────────

// ── Tool summary text generation ──────────────────────────────
type StepLike = { tool: string; status: string; duration?: number }

function getToolSummary(steps: StepLike[]): string {
  if (steps.length === 0) return 'Running…'
  if (steps.length === 1) {
    switch (steps[0].tool) {
      case 'web_search':      return 'Searched the web'
      case 'deep_research':   return 'Researched in depth'
      case 'run_python':      return 'Executed Python code'
      case 'run_node':        return 'Executed Node.js code'
      case 'shell_exec':      return 'Ran a command'
      case 'file_read':       return 'Read a file'
      case 'file_write':      return 'Created a file'
      case 'file_edit':       return 'Edited a file'
      case 'file_list':       return 'Listed files'
      case 'system_info':     return 'Checked system info'
      case 'screenshot':      return 'Took a screenshot'
      case 'screen_read':     return 'Read the screen'
      case 'open_browser':    return 'Opened browser'
      case 'get_market_data': return 'Fetched market data'
      case 'notify':          return 'Sent notification'
      case 'manage_goals':    return 'Updated goals'
      case 'memory_recall':   return 'Recalled memory'
      case 'memory_store':    return 'Stored to memory'
      case 'git_commit':      return 'Committed to git'
      case 'git_push':        return 'Pushed to git'
      case 'mouse_click':     return 'Clicked on screen'
      case 'keyboard_type':   return 'Typed on keyboard'
      case 'respond':         return 'Composed response'
      default:                return `Ran ${steps[0].tool}`
    }
  }
  // Multiple steps — group by action type
  const searched = steps.filter(s => ['web_search', 'deep_research'].includes(s.tool))
  const read     = steps.filter(s => s.tool === 'file_read')
  const wrote    = steps.filter(s => ['file_write', 'file_edit'].includes(s.tool))
  const ran      = steps.filter(s => ['run_python', 'run_node', 'shell_exec'].includes(s.tool))
  const screen   = steps.filter(s => ['screenshot', 'screen_read', 'mouse_click', 'keyboard_type'].includes(s.tool))
  const other    = steps.filter(s =>
    !['web_search','deep_research','file_read','file_write','file_edit',
      'run_python','run_node','shell_exec','screenshot','screen_read',
      'mouse_click','keyboard_type'].includes(s.tool)
  )
  const parts: string[] = []
  if (searched.length) parts.push(searched.length === 1 ? 'searched the web' : `ran ${searched.length} searches`)
  if (read.length)     parts.push(read.length === 1     ? 'read a file'      : `read ${read.length} files`)
  if (wrote.length)    parts.push(wrote.length === 1    ? 'wrote a file'     : `wrote ${wrote.length} files`)
  if (ran.length)      parts.push(ran.length === 1      ? 'ran a command'    : `ran ${ran.length} commands`)
  if (screen.length)   parts.push(screen.length === 1   ? 'controlled screen': `ran ${screen.length} screen actions`)
  if (other.length)    parts.push(other.length === 1    ? other[0].tool      : `${other.length} more actions`)
  return parts.length ? parts.join(', ') : `ran ${steps.length} steps`
}

// ── ToolExecutionCard — collapsible tool-execution card ────
function ToolExecutionCard({ phases }: { phases: Phase[] }) {
  const [open, setOpen] = useState(false)

  // Flatten all steps from all phases into one list
  const allSteps = phases.flatMap(p => p.steps)
  const totalSteps = allSteps.length
  if (totalSteps === 0) return null

  const anyRunning = allSteps.some(s => s.status === 'running' || s.status === 'pending')
  const anyFailed  = allSteps.some(s => s.status === 'failed')
  const allDone    = !anyRunning

  // Total time = sum of all step durations, or phase count hint
  const totalMs = allSteps.reduce((acc, s) => acc + (s.duration ?? 0), 0)
  const timeStr = totalMs > 0
    ? totalMs >= 1000 ? `${(totalMs / 1000).toFixed(1)}s` : `${totalMs}ms`
    : anyRunning ? '…' : ''

  const summary = getToolSummary(allSteps)
  const multiPhase = phases.length > 1

  return (
    <div style={{
      width: '100%', marginBottom: 8,
      background: '#161616',
      border: '1px solid #2a2a2a',
      borderRadius: 8, overflow: 'hidden',
      fontFamily: 'var(--mono)',
    }}>
      {/* Header row — always visible, click to toggle */}
      <div
        onClick={() => setOpen(o => !o)}
        style={{
          display: 'flex', alignItems: 'center', gap: 8,
          padding: '7px 12px', cursor: 'pointer',
          userSelect: 'none',
        }}
      >
        {/* Chevron */}
        <span style={{
          fontSize: 9, color: '#555',
          transition: 'transform 0.15s',
          display: 'inline-block',
          transform: open ? 'rotate(90deg)' : 'rotate(0deg)',
        }}>▶</span>

        {/* Summary */}
        <span style={{ flex: 1, fontSize: 11, color: '#888' }}>
          {multiPhase
            ? <><span style={{ color: '#666' }}>Plan · </span>{summary}</>
            : summary
          }
        </span>

        {/* Time */}
        {timeStr && (
          <span style={{ fontSize: 10, color: '#555' }}>{timeStr}</span>
        )}

        {/* Status dot */}
        <span style={{
          fontSize: 11,
          color: anyRunning ? '#f97316' : anyFailed ? '#ef4444' : '#4ade80',
        }}>
          {anyRunning ? (
            <span style={{ animation: 'pulse-dot 1s infinite' }}>●</span>
          ) : anyFailed ? '✗' : '✓'}
        </span>
      </div>

      {/* Expanded detail */}
      {open && (
        <div style={{
          borderTop: '1px solid #222',
          padding: '6px 0',
        }}>
          {phases.map((phase, pi) => (
            <div key={pi}>
              {/* Phase header — only when multiple phases */}
              {multiPhase && (
                <div style={{
                  display: 'flex', alignItems: 'center', gap: 6,
                  padding: '4px 12px 2px',
                }}>
                  <span style={{ fontSize: 10, color: '#f97316' }}>📋</span>
                  <span style={{ fontSize: 10, color: '#666' }}>
                    Phase {phase.index}/{phase.total}: {phase.name}
                  </span>
                  <span style={{
                    fontSize: 9,
                    color: phase.status === 'done' ? '#4ade80' : phase.status === 'pending' ? '#555' : '#f97316',
                  }}>
                    {phase.status === 'done' ? '✓' : phase.status === 'pending' ? '○' : '●'}
                  </span>
                </div>
              )}

              {/* Steps */}
              {phase.steps.map((step, si) => {
                const statusColor =
                  step.status === 'done'    ? '#4ade80' :
                  step.status === 'failed'  ? '#ef4444' :
                  step.status === 'running' ? '#f97316' : '#444'
                const statusIcon =
                  step.status === 'done'    ? '✓' :
                  step.status === 'failed'  ? '✗' :
                  step.status === 'running' ? '●' : '○'
                const durStr = step.duration
                  ? step.duration >= 1000
                    ? ` ${(step.duration / 1000).toFixed(1)}s`
                    : ` ${step.duration}ms`
                  : ''

                return (
                  <div key={si} style={{
                    display: 'flex', alignItems: 'baseline', gap: 8,
                    padding: '3px 12px 3px 28px',
                  }}>
                    <span style={{ fontSize: 10, color: statusColor, flexShrink: 0 }}>{statusIcon}</span>
                    <span style={{ fontSize: 11, color: '#FF8C00', flexShrink: 0, fontWeight: 600 }}>
                      {step.tool}
                    </span>
                    {durStr && (
                      <span style={{ fontSize: 10, color: '#444', flexShrink: 0 }}>{durStr}</span>
                    )}
                  </div>
                )
              })}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

// ── ChatMessage ───────────────────────────────────────────────

function ChatMessage({ message }: { message: Message }) {
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle')
  const isUser     = message.role === 'user'
  const isBriefing = !!message.isBriefing
  const presentedContent = isUser ? message.content : presentAssistantContent(message.content)

  const copyMessage = async () => {
    try {
      await navigator.clipboard.writeText(presentedContent)
      setCopyState('copied')
    } catch {
      setCopyState('failed')
    }
    setTimeout(() => setCopyState('idle'), 2000)
  }

  return (
    <div style={{
      marginBottom: 24,
      display: 'flex', flexDirection: 'column',
      alignItems: isUser ? 'flex-end' : 'flex-start',
      animation: 'fadeInUp 0.25s ease-out',
    }}>
      {/* Label — briefing gets an orange pill, normal messages get plain text */}
      {isBriefing ? (
        <div style={{
          display: 'flex', alignItems: 'center', gap: 6, marginBottom: 6, paddingLeft: 4,
        }}>
          <span style={{
            fontSize: 9, fontFamily: 'var(--mono)', textTransform: 'uppercase',
            letterSpacing: '0.12em', color: '#f97316',
            background: 'rgba(249,115,22,0.12)',
            border: '1px solid rgba(249,115,22,0.25)',
            borderRadius: 4, padding: '2px 6px',
          }}>
            {message.briefingLabel ?? 'Morning Briefing'}
          </span>
        </div>
      ) : (
        <div style={{
          fontSize: 9, color: 'var(--muted)', textTransform: 'uppercase',
          letterSpacing: '0.1em', marginBottom: 4,
          fontFamily: 'var(--mono)',
          paddingLeft: isUser ? 0 : 4,
          paddingRight: isUser ? 4 : 0,
        }}>
          {isUser ? 'You' : 'Aiden'}
        </div>
      )}

      {/* Tool execution card */}
      {!isUser && message.phases && message.phases.length > 0 && (
        <ToolExecutionCard phases={message.phases} />
      )}

      {isUser && message.attachments && message.attachments.length > 0 && (
        <div className="message-attachments">
          {message.attachments.map((attachment) => (
            <span key={attachment.id}>📎 {attachment.name} <small>{attachment.size} bytes</small></span>
          ))}
        </div>
      )}

      {/* Bubble */}
      <div className={`message-bubble ${isUser ? 'is-user' : 'is-assistant'}`} style={{
        position: 'relative', maxWidth: '85%',
        background: isUser ? 'var(--bg2)' : isBriefing ? 'rgba(249,115,22,0.04)' : 'transparent',
        border: `1px solid ${
          isUser
            ? 'var(--border2)'
            : isBriefing
              ? 'rgba(249,115,22,0.18)'
              : 'transparent'
        }`,
        borderRadius: isUser ? '15px 15px 4px 15px' : 0,
        padding: isUser ? '10px 14px' : '2px 4px',
      }}>
        {/* Thinking dots */}
        {message.isStreaming && !message.content && (
          <div style={{ display: 'flex', gap: 4, padding: '4px 0' }}>
            {[0, 1, 2].map(i => (
              <span key={i} style={{
                width: 6, height: 6, borderRadius: '50%',
                background: 'var(--orange)', display: 'inline-block',
                animation: `thinkingPulse 1.4s ${i * 0.2}s infinite ease-in-out`,
              }} />
            ))}
          </div>
        )}

        {/* Content */}
        {presentedContent && (
          <div style={{
            fontFamily: 'var(--sans)', fontSize: 15,
            color: isUser ? 'var(--text)' : 'var(--muted3)',
            lineHeight: 1.65, whiteSpace: 'pre-wrap',
          }}>
            <SafeMarkdown content={presentedContent} />
          </div>
        )}

        {/* Copy button */}
        {presentedContent && !message.isStreaming && (
          <button type="button" aria-label="Copy message" onClick={copyMessage} className="copy-btn" style={{
            position: 'absolute', top: 8, right: 8,
            background: 'var(--bg3)', border: '1px solid var(--border2)',
            borderRadius: 4, padding: '2px 8px',
            fontFamily: 'var(--mono)', fontSize: 10,
            color: copyState === 'copied' ? 'var(--green)' : 'var(--muted)',
            cursor: 'pointer',
          }}>
            <span aria-live="polite">{copyState === 'copied' ? '✓ copied' : copyState === 'failed' ? 'Copy unavailable' : '⎘ copy'}</span>
          </button>
        )}
      </div>

      {/* Provider badge */}
      {!isUser && message.provider && !message.isStreaming && (
        <div style={{
          fontSize: 9, color: 'var(--muted)', marginTop: 4,
          fontFamily: 'var(--mono)', paddingLeft: 4,
        }}>
          via {message.provider}
        </div>
      )}
    </div>
  )
}

// ── SettingsSection ───────────────────────────────────────────

function SettingsSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="settings-section">
      <h2>{title}</h2>
      {children}
    </section>
  )
}

// ── LocalAISection ────────────────────────────────────────────

interface OllamaDiscovery {
  available: boolean
  models:    { name: string; role: string }[]
  assigned?: { planner: string|null; responder: string|null; coder: string|null; fast: string|null }
}

function LocalAISection() {
  const [data,    setData]    = useState<OllamaDiscovery | null>(null)
  const [loading, setLoading] = useState(true)
  const [responder, setResponder] = useState('')
  const [coder,     setCoder]     = useState('')
  const [fast,      setFast]      = useState('')
  const [saving,    setSaving]    = useState(false)
  const [toast,     setToast]     = useState('')

  const fetchModels = async () => {
    setLoading(true)
    try {
      const r = await fetch('/api/ollama/models')
      const d = await r.json() as OllamaDiscovery
      setData(d)
      if (d.assigned) {
        setResponder(d.assigned.responder || '')
        setCoder(d.assigned.coder     || '')
        setFast(d.assigned.fast       || '')
      }
    } catch {
      setData({ available: false, models: [] })
    }
    setLoading(false)
  }

  useEffect(() => { fetchModels() }, [])

  const save = async () => {
    setSaving(true)
    try {
      await fetch('/api/ollama/config', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ responder, coder, fast }),
      })
      setToast('✅ Local AI models updated')
      setTimeout(() => setToast(''), 3000)
    } catch {}
    setSaving(false)
  }

  const allModels = data?.models?.map(m => m.name) || []

  return (
    <div style={{
      background: 'var(--bg2)', border: '1px solid var(--border)',
      borderRadius: 8, padding: '12px 14px', marginBottom: 16,
      borderLeft: `3px solid ${data?.available ? 'var(--green)' : 'var(--muted)'}`,
    }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 }}>
        <span style={{ fontSize: 12, fontFamily: 'var(--mono)', color: 'var(--text)', fontWeight: 600 }}>
          🖥 Local AI (Ollama)
        </span>
        <span style={{
          marginLeft: 'auto', fontSize: 9, fontFamily: 'var(--mono)',
          color: data?.available ? 'var(--green)' : 'var(--muted)',
          background: data?.available ? 'rgba(34,197,94,0.1)' : 'var(--bg3)',
          padding: '2px 7px', borderRadius: 10,
        }}>
          {loading ? 'detecting...' : data?.available
            ? `✓ running — ${data.models.length} model${data.models.length !== 1 ? 's' : ''}`
            : '● not running'}
        </span>
        <button onClick={fetchModels} title="Refresh" style={{
          fontSize: 11, background: 'transparent', border: 'none',
          color: 'var(--muted2)', cursor: 'pointer', padding: '0 4px',
        }}>↺</button>
      </div>

      {data?.available && allModels.length > 0 ? (
        <>
          {[
            { label: 'Chat / Responder', val: responder, set: setResponder },
            { label: 'Code tasks',       val: coder,     set: setCoder     },
            { label: 'Fast / Executor',  val: fast,      set: setFast      },
          ].map(row => (
            <div key={row.label} style={{ marginBottom: 8 }}>
              <div style={{ fontSize: 9, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '0.08em', marginBottom: 3, fontFamily: 'var(--mono)' }}>
                {row.label}
              </div>
              <select
                value={row.val}
                onChange={e => row.set(e.target.value)}
                style={{
                  width: '100%', background: 'var(--bg3)',
                  border: '1px solid var(--border2)', borderRadius: 5,
                  padding: '6px 10px', fontFamily: 'var(--mono)', fontSize: 11,
                  color: 'var(--text)', outline: 'none',
                }}
              >
                <option value="">— auto (best available) —</option>
                {allModels.map(m => (
                  <option key={m} value={m}>{m}</option>
                ))}
              </select>
            </div>
          ))}
          <button onClick={save} disabled={saving} style={{
            width: '100%', marginTop: 6, padding: '7px', borderRadius: 5,
            background: 'var(--orange)', border: 'none', color: '#000',
            fontFamily: 'var(--mono)', fontSize: 11, fontWeight: 600,
            cursor: saving ? 'default' : 'pointer', opacity: saving ? 0.7 : 1,
          }}>
            {saving ? 'Saving...' : 'Save Local AI Settings'}
          </button>
          {toast && (
            <div style={{ fontSize: 10, color: 'var(--green)', fontFamily: 'var(--mono)', marginTop: 6, textAlign: 'center' }}>
              {toast}
            </div>
          )}
        </>
      ) : !loading ? (
        <div>
          <div style={{ fontSize: 11, color: 'var(--muted2)', fontFamily: 'var(--mono)', marginBottom: 8 }}>
            Run Aiden completely offline with free local AI models.
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <a href="https://ollama.com" target="_blank" rel="noopener noreferrer" style={{
              flex: 1, padding: '6px', borderRadius: 5, textAlign: 'center',
              background: 'var(--orange)', color: '#000', textDecoration: 'none',
              fontFamily: 'var(--mono)', fontSize: 11, fontWeight: 600,
            }}>
              Download Ollama →
            </a>
            <button onClick={fetchModels} style={{
              padding: '6px 12px', borderRadius: 5, background: 'transparent',
              border: '1px solid var(--border2)', color: 'var(--muted2)',
              fontFamily: 'var(--mono)', fontSize: 11, cursor: 'pointer',
            }}>
              Refresh ↺
            </button>
          </div>
        </div>
      ) : null}
    </div>
  )
}

// ── ApiKeysTab ────────────────────────────────────────────────

function ApiKeysTab() {
  const {
    providers, routing, addingProvider, setAddingProvider,
    providerKeys, setProviderKeys, providerModels, setProviderModels,
    savingKey, saveKey, toggleProvider, deleteProvider, resetLimits,
  } = useDevOS()

  // ── Inline key validation ────────────────────────────────────
  const [keyValidation, setKeyValidation] = useState<Record<string, 'valid' | 'invalid' | 'checking' | null>>({})

  const validateApiKey = async (provider: string, key: string): Promise<boolean> => {
    if (!key.trim()) return false
    try {
      const r = await fetch('/api/providers/validate', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ provider, key }),
      })
      const data = await r.json() as any
      return data.valid === true
    } catch {
      return false
    }
  }

  return (
    <div>
      {/* Local AI section — shown above cloud providers */}
      <LocalAISection />

      {/* Reset limits */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 16 }}>
        <div style={{ fontSize: 10, color: 'var(--muted)', fontFamily: 'var(--mono)', textTransform: 'uppercase', letterSpacing: '0.1em' }}>
          Configured APIs
        </div>
        <button onClick={resetLimits} style={{
          fontSize: 10, padding: '3px 10px', borderRadius: 4,
          background: 'transparent', border: '1px solid var(--border2)',
          color: 'var(--muted2)', fontFamily: 'var(--mono)', cursor: 'pointer',
        }}>
          Reset Rate Limits
        </button>
      </div>

      {/* Existing providers */}
      {providers.map((p: any) => (
        <div key={p.name} style={{
          background: 'var(--bg2)', border: '1px solid var(--border)',
          borderRadius: 8, padding: '10px 14px', marginBottom: 8,
          display: 'flex', alignItems: 'center', gap: 10,
        }}>
          <div style={{
            width: 8, height: 8, borderRadius: '50%', flexShrink: 0,
            background: p.rateLimited ? 'var(--red)' : p.enabled ? 'var(--green)' : 'var(--muted)',
          }} />
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 12, color: 'var(--text)', fontFamily: 'var(--mono)' }}>
              {p.name}
              {p.rateLimited && <span style={{ color: 'var(--red)', marginLeft: 8, fontSize: 10 }}>rate limited</span>}
            </div>
            <div style={{ fontSize: 10, color: 'var(--muted)', fontFamily: 'var(--mono)', marginTop: 2 }}>
              {p.provider} · {p.model} · {p.usageCount || 0} calls
            </div>
          </div>
          <button onClick={() => toggleProvider(p.name, !p.enabled)} style={{
            fontSize: 10, padding: '2px 8px', borderRadius: 4,
            background: 'transparent', border: '1px solid var(--border2)',
            color: p.enabled ? 'var(--green)' : 'var(--muted)', fontFamily: 'var(--mono)', cursor: 'pointer',
          }}>
            {p.enabled ? 'on' : 'off'}
          </button>
          <button onClick={() => deleteProvider(p.name)} style={{
            fontSize: 10, padding: '2px 8px', borderRadius: 4,
            background: 'transparent', border: '1px solid rgba(239,68,68,0.3)',
            color: 'var(--red)', fontFamily: 'var(--mono)', cursor: 'pointer',
          }}>
            ✕
          </button>
        </div>
      ))}

      {/* Add new provider */}
      <div style={{ marginTop: 16 }}>
        <div style={{ fontSize: 10, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '0.1em', marginBottom: 10, fontFamily: 'var(--mono)' }}>
          Add Provider
        </div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 12 }}>
          {Object.entries(PROVIDER_INFO).map(([id, info]) => (
            <button key={id} onClick={() => setAddingProvider(addingProvider === id ? null : id)} style={{
              padding: '4px 12px', borderRadius: 6,
              background: addingProvider === id ? 'rgba(249,115,22,0.12)' : 'var(--bg2)',
              border: `1px solid ${addingProvider === id ? 'rgba(249,115,22,0.3)' : 'var(--border2)'}`,
              color: addingProvider === id ? 'var(--orange)' : 'var(--muted2)',
              fontFamily: 'var(--mono)', fontSize: 11, cursor: 'pointer',
            }}>
              {info.label}
            </button>
          ))}
        </div>

        {addingProvider && (
          <div style={{
            background: 'var(--bg2)', border: '1px solid var(--border)',
            borderRadius: 8, padding: 14, marginBottom: 8,
          }}>
            <div style={{ fontSize: 11, color: 'var(--muted2)', fontFamily: 'var(--mono)', marginBottom: 10 }}>
              Get free key:{' '}
              <a href={PROVIDER_INFO[addingProvider]?.freeUrl} target="_blank" rel="noopener"
                style={{ color: 'var(--orange)', textDecoration: 'none' }}>
                {PROVIDER_INFO[addingProvider]?.freeUrl}
              </a>
            </div>
            <div style={{ position: 'relative', marginBottom: 8 }}>
              <input
                placeholder="Paste API key..."
                value={providerKeys[addingProvider] || ''}
                onChange={e => {
                  const val = e.target.value
                  setProviderKeys(prev => ({ ...prev, [addingProvider]: val }))
                  // Reset validation status when user edits
                  setKeyValidation(prev => ({ ...prev, [addingProvider]: null }))
                }}
                onBlur={async (e) => {
                  const key = e.target.value.trim()
                  if (!key || !addingProvider) return
                  setKeyValidation(prev => ({ ...prev, [addingProvider]: 'checking' }))
                  const valid = await validateApiKey(addingProvider, key)
                  setKeyValidation(prev => ({ ...prev, [addingProvider]: valid ? 'valid' : 'invalid' }))
                }}
                style={{
                  width: '100%', background: 'var(--bg3)',
                  border: `1px solid ${
                    addingProvider && keyValidation[addingProvider] === 'valid'   ? 'rgba(34,197,94,0.5)'  :
                    addingProvider && keyValidation[addingProvider] === 'invalid' ? 'rgba(239,68,68,0.5)'  :
                    'var(--border2)'
                  }`,
                  borderRadius: 6,
                  padding: '8px 12px', fontFamily: 'var(--mono)', fontSize: 12,
                  color: 'var(--text)', outline: 'none', boxSizing: 'border-box',
                  transition: 'border-color 0.2s',
                }}
              />
              {/* Inline validation badge */}
              {addingProvider && keyValidation[addingProvider] === 'checking' && (
                <span style={{ position: 'absolute', right: 10, top: '50%', transform: 'translateY(-50%)', fontFamily: 'var(--mono)', fontSize: 10, color: '#888' }}>
                  checking...
                </span>
              )}
              {addingProvider && keyValidation[addingProvider] === 'valid' && (
                <span style={{ position: 'absolute', right: 10, top: '50%', transform: 'translateY(-50%)', fontFamily: 'var(--mono)', fontSize: 10, color: '#22c55e' }}>
                  ✓ valid
                </span>
              )}
              {addingProvider && keyValidation[addingProvider] === 'invalid' && (
                <span style={{ position: 'absolute', right: 10, top: '50%', transform: 'translateY(-50%)', fontFamily: 'var(--mono)', fontSize: 10, color: '#ef4444' }}>
                  ✗ invalid
                </span>
              )}
            </div>
            <select
              value={providerModels[addingProvider] || ''}
              onChange={e => setProviderModels(prev => ({ ...prev, [addingProvider]: e.target.value }))}
              style={{
                width: '100%', background: 'var(--bg3)',
                border: '1px solid var(--border2)', borderRadius: 6,
                padding: '8px 12px', fontFamily: 'var(--mono)', fontSize: 12,
                color: 'var(--text)', outline: 'none', marginBottom: 10,
              }}
            >
              <option value="">Default model</option>
              {PROVIDER_INFO[addingProvider]?.models.map((m: string) => (
                <option key={m} value={m}>{m}</option>
              ))}
            </select>
            <button
              onClick={() => saveKey(addingProvider)}
              disabled={!(providerKeys[addingProvider] || '').trim() || savingKey}
              style={{
                width: '100%', padding: '8px', borderRadius: 6,
                background: 'var(--orange)', border: 'none',
                color: '#000', fontFamily: 'var(--mono)', fontSize: 12,
                fontWeight: 600, cursor: 'pointer',
                opacity: !(providerKeys[addingProvider] || '').trim() || savingKey ? 0.5 : 1,
              }}
            >
              {savingKey ? 'Saving...' : 'Save API Key'}
            </button>
          </div>
        )}
      </div>

      {/* Routing info */}
      <div style={{ marginTop: 16, padding: 12, background: 'var(--bg2)', border: '1px solid var(--border)', borderRadius: 8 }}>
        <div style={{ fontSize: 10, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '0.1em', marginBottom: 6, fontFamily: 'var(--mono)' }}>
          Routing
        </div>
        <div style={{ fontSize: 11, color: 'var(--muted2)', fontFamily: 'var(--mono)' }}>
          Mode: {routing?.mode || 'auto'} · Ollama fallback: {routing?.fallbackToOllama ? 'on' : 'off'}
        </div>
      </div>
    </div>
  )
}

// ── CustomProvidersTab ────────────────────────────────────────

const CUSTOM_TEMPLATES: {
  id: string; label: string; baseUrl: string; defaultModel: string; keyRequired: boolean; docsUrl: string
}[] = [
  { id: 'together',  label: 'Together AI',   baseUrl: 'https://api.together.xyz/v1/chat/completions',            defaultModel: 'meta-llama/Llama-3-70b-chat-hf',   keyRequired: true,  docsUrl: 'https://api.together.ai' },
  { id: 'fireworks', label: 'Fireworks AI',  baseUrl: 'https://api.fireworks.ai/inference/v1/chat/completions',  defaultModel: 'accounts/fireworks/models/llama-v3p1-70b-instruct', keyRequired: true, docsUrl: 'https://fireworks.ai' },
  { id: 'deepinfra', label: 'DeepInfra',     baseUrl: 'https://api.deepinfra.com/v1/openai/chat/completions',   defaultModel: 'meta-llama/Llama-3.3-70B-Instruct', keyRequired: true,  docsUrl: 'https://deepinfra.com/dash' },
  { id: 'perplexity',label: 'Perplexity',    baseUrl: 'https://api.perplexity.ai/chat/completions',             defaultModel: 'llama-3.1-sonar-large-128k-online', keyRequired: true,  docsUrl: 'https://docs.perplexity.ai' },
  { id: 'lmstudio',  label: 'LM Studio',     baseUrl: 'http://localhost:1234/v1/chat/completions',              defaultModel: 'local-model',                       keyRequired: false, docsUrl: 'https://lmstudio.ai' },
  { id: 'ollama-oc', label: 'Ollama (OpenAI compat)', baseUrl: 'http://localhost:11434/v1/chat/completions',    defaultModel: 'llama3.2',                          keyRequired: false, docsUrl: 'https://ollama.com' },
  { id: 'vllm',      label: 'vLLM / TabbyAPI', baseUrl: 'http://localhost:8000/v1/chat/completions',           defaultModel: 'your-model-name',                   keyRequired: false, docsUrl: 'https://docs.vllm.ai' },
  { id: 'custom',    label: 'Custom Endpoint', baseUrl: '',                                                     defaultModel: '',                                  keyRequired: false, docsUrl: '' },
]

function CustomProvidersTab() {
  const [customProviders, setCustomProviders]   = useState<any[]>([])
  const [loading, setLoading]                   = useState(true)
  const [selectedTemplate, setSelectedTemplate] = useState<string | null>(null)
  const [form, setForm]                         = useState({ displayName: '', baseUrl: '', apiKey: '', model: '', tier: 5 })
  const [saving, setSaving]                     = useState(false)
  const [testing, setTesting]                   = useState<string | null>(null)
  const [testResult, setTestResult]             = useState<Record<string, { ok: boolean; msg: string }>>({})

  const fetchList = async () => {
    try {
      const r    = await fetch('/api/providers/custom')
      const data = await r.json() as any
      setCustomProviders(data.customProviders || [])
    } catch { /* server may be starting */ }
    setLoading(false)
  }

  useEffect(() => { fetchList() }, [])

  const pickTemplate = (tid: string) => {
    const t = CUSTOM_TEMPLATES.find(t => t.id === tid)
    if (!t) return
    setSelectedTemplate(tid)
    setForm({ displayName: t.label, baseUrl: t.baseUrl, apiKey: '', model: t.defaultModel, tier: 5 })
  }

  const handleSave = async () => {
    if (!form.displayName || !form.baseUrl || !form.model) return
    setSaving(true)
    try {
      await fetch('/api/providers/custom', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify(form),
      })
      setSelectedTemplate(null)
      setForm({ displayName: '', baseUrl: '', apiKey: '', model: '', tier: 5 })
      await fetchList()
    } catch { /* noop */ }
    setSaving(false)
  }

  const handleDelete = async (id: string) => {
    await fetch(`/api/providers/custom/${id}`, { method: 'DELETE' })
    await fetchList()
  }

  const handleTest = async (id: string) => {
    setTesting(id)
    try {
      const r    = await fetch(`/api/providers/custom/${id}/test`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
      const data = await r.json() as any
      setTestResult(prev => ({ ...prev, [id]: { ok: data.valid, msg: data.valid ? `✓ ${data.reply || 'ok'}` : `✗ ${data.error || 'failed'}` } }))
    } catch (e: any) {
      setTestResult(prev => ({ ...prev, [id]: { ok: false, msg: `✗ ${e.message}` } }))
    }
    setTesting(null)
  }

  const inputStyle: CSSProperties = {
    width: '100%', background: 'var(--bg3)', border: '1px solid var(--border2)',
    borderRadius: 6, padding: '7px 10px', fontFamily: 'var(--mono)', fontSize: 11,
    color: 'var(--text)', outline: 'none', boxSizing: 'border-box', marginBottom: 6,
  }

  return (
    <div>
      <div style={{ fontSize: 10, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '0.1em', marginBottom: 12, fontFamily: 'var(--mono)' }}>
        Any OpenAI-Compatible Endpoint
      </div>

      {/* Existing custom providers */}
      {!loading && customProviders.length > 0 && (
        <div style={{ marginBottom: 16 }}>
          <div style={{ fontSize: 10, color: 'var(--muted)', fontFamily: 'var(--mono)', marginBottom: 8 }}>Configured</div>
          {customProviders.map((cp: any) => (
            <div key={cp.id} style={{
              background: 'var(--bg2)', border: '1px solid var(--border)',
              borderRadius: 8, padding: '10px 14px', marginBottom: 6,
            }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <div style={{ width: 7, height: 7, borderRadius: '50%', background: cp.enabled ? 'var(--green)' : 'var(--muted)', flexShrink: 0 }} />
                <div style={{ flex: 1 }}>
                  <div style={{ fontSize: 12, color: 'var(--text)', fontFamily: 'var(--mono)' }}>{cp.displayName}</div>
                  <div style={{ fontSize: 10, color: 'var(--muted)', fontFamily: 'var(--mono)', marginTop: 2 }}>{cp.baseUrl} · {cp.model}</div>
                  {testResult[cp.id] && (
                    <div style={{ fontSize: 10, fontFamily: 'var(--mono)', marginTop: 3, color: testResult[cp.id].ok ? 'var(--green)' : 'var(--red)' }}>
                      {testResult[cp.id].msg}
                    </div>
                  )}
                </div>
                <button onClick={() => handleTest(cp.id)} disabled={testing === cp.id} style={{
                  fontSize: 10, padding: '2px 8px', borderRadius: 4, cursor: 'pointer',
                  background: 'transparent', border: '1px solid var(--border2)', color: 'var(--muted2)', fontFamily: 'var(--mono)',
                }}>
                  {testing === cp.id ? '...' : 'test'}
                </button>
                <button onClick={() => handleDelete(cp.id)} style={{
                  fontSize: 10, padding: '2px 8px', borderRadius: 4, cursor: 'pointer',
                  background: 'transparent', border: '1px solid rgba(239,68,68,0.3)', color: 'var(--red)', fontFamily: 'var(--mono)',
                }}>✕</button>
              </div>
            </div>
          ))}
        </div>
      )}
      {loading && <div style={{ fontSize: 11, color: 'var(--muted)', fontFamily: 'var(--mono)', marginBottom: 12 }}>Loading...</div>}

      {/* Template picker */}
      <div style={{ fontSize: 10, color: 'var(--muted)', fontFamily: 'var(--mono)', marginBottom: 8 }}>Add Provider</div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5, marginBottom: 12 }}>
        {CUSTOM_TEMPLATES.map(t => (
          <button key={t.id} onClick={() => pickTemplate(t.id)} style={{
            padding: '3px 10px', borderRadius: 5, fontSize: 10, cursor: 'pointer',
            background: selectedTemplate === t.id ? 'rgba(249,115,22,0.12)' : 'var(--bg2)',
            border: `1px solid ${selectedTemplate === t.id ? 'rgba(249,115,22,0.3)' : 'var(--border2)'}`,
            color: selectedTemplate === t.id ? 'var(--orange)' : 'var(--muted2)',
            fontFamily: 'var(--mono)',
          }}>{t.label}</button>
        ))}
      </div>

      {/* Add form */}
      {selectedTemplate !== null && (
        <div style={{ background: 'var(--bg2)', border: '1px solid var(--border)', borderRadius: 8, padding: 14, marginBottom: 8 }}>
          {CUSTOM_TEMPLATES.find(t => t.id === selectedTemplate)?.docsUrl && (
            <div style={{ fontSize: 10, color: 'var(--muted)', fontFamily: 'var(--mono)', marginBottom: 8 }}>
              Docs:{' '}
              <a href={CUSTOM_TEMPLATES.find(t => t.id === selectedTemplate)?.docsUrl} target="_blank" rel="noopener" style={{ color: 'var(--orange)', textDecoration: 'none' }}>
                {CUSTOM_TEMPLATES.find(t => t.id === selectedTemplate)?.docsUrl}
              </a>
            </div>
          )}
          <input placeholder="Display name *" value={form.displayName} onChange={e => setForm(f => ({ ...f, displayName: e.target.value }))} style={inputStyle} />
          <input placeholder="Base URL (full chat/completions endpoint) *" value={form.baseUrl} onChange={e => setForm(f => ({ ...f, baseUrl: e.target.value }))} style={inputStyle} />
          <input placeholder="API key (leave empty for local)" value={form.apiKey} onChange={e => setForm(f => ({ ...f, apiKey: e.target.value }))} style={{ ...inputStyle, fontFamily: 'monospace' }} type="password" />
          <input placeholder="Model name *" value={form.model} onChange={e => setForm(f => ({ ...f, model: e.target.value }))} style={inputStyle} />
          <div style={{ display: 'flex', gap: 6, marginTop: 4 }}>
            <button
              onClick={handleSave}
              disabled={!form.displayName || !form.baseUrl || !form.model || saving}
              style={{
                flex: 1, padding: '7px', borderRadius: 6, cursor: 'pointer',
                background: 'var(--orange)', border: 'none',
                color: '#000', fontFamily: 'var(--mono)', fontSize: 11, fontWeight: 600,
                opacity: (!form.displayName || !form.baseUrl || !form.model || saving) ? 0.5 : 1,
              }}
            >
              {saving ? 'Saving...' : 'Save Provider'}
            </button>
            <button onClick={() => setSelectedTemplate(null)} style={{
              padding: '7px 14px', borderRadius: 6, cursor: 'pointer',
              background: 'transparent', border: '1px solid var(--border2)',
              color: 'var(--muted)', fontFamily: 'var(--mono)', fontSize: 11,
            }}>Cancel</button>
          </div>
        </div>
      )}

      <div style={{ marginTop: 12, padding: 10, background: 'var(--bg2)', border: '1px solid var(--border)', borderRadius: 6 }}>
        <div style={{ fontSize: 10, color: 'var(--muted)', fontFamily: 'var(--mono)', lineHeight: 1.7 }}>
          Custom providers use the OpenAI chat/completions wire format.<br />
          They join the routing chain before Ollama fallback (tier 5).<br />
          Leave API key empty for local endpoints (LM Studio, vLLM, Ollama).
        </div>
      </div>
    </div>
  )
}

// ── KnowledgeBaseTab ──────────────────────────────────────────

// Format badge colours: PDF=red, EPUB=purple, TXT=blue, MD=green
const FORMAT_COLORS: Record<string, { bg: string; text: string; label: string }> = {
  pdf:      { bg: 'rgba(239,68,68,0.15)',   text: '#ef4444', label: 'PDF'  },
  epub:     { bg: 'rgba(168,85,247,0.15)',  text: '#a855f7', label: 'EPUB' },
  txt:      { bg: 'rgba(59,130,246,0.15)',  text: '#3b82f6', label: 'TXT'  },
  md:       { bg: 'rgba(34,197,94,0.15)',   text: '#22c55e', label: 'MD'   },
  markdown: { bg: 'rgba(34,197,94,0.15)',   text: '#22c55e', label: 'MD'   },
}

function KnowledgeBaseTab() {
  const {
    knowledgeFiles, knowledgeStats, uploadingFile,
    uploadCategory, setUploadCategory,
    knowledgeInputRef, handleKnowledgeUpload, handleKnowledgeDelete,
  } = useDevOS()

  return (
    <div>
      <SettingsSection title="Knowledge Base">
        {knowledgeStats && (
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, marginBottom: 16 }}>
            {[
              { label: 'Files',  value: knowledgeStats.files  || 0 },
              { label: 'Chunks', value: knowledgeStats.chunks || 0 },
            ].map(s => (
              <div key={s.label} style={{
                background: 'var(--bg2)', border: '1px solid var(--border)',
                borderRadius: 6, padding: '10px 12px',
              }}>
                <div style={{ fontSize: 9, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '0.1em', marginBottom: 4, fontFamily: 'var(--mono)' }}>{s.label}</div>
                <div style={{ fontSize: 18, color: 'var(--text)', fontFamily: 'var(--mono)', fontWeight: 600 }}>{s.value}</div>
              </div>
            ))}
          </div>
        )}

        {/* Upload row */}
        <div style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
          <select
            value={uploadCategory}
            onChange={e => setUploadCategory(e.target.value)}
            style={{
              flex: 1, background: 'var(--bg2)', border: '1px solid var(--border2)',
              borderRadius: 6, padding: '8px 10px', fontFamily: 'var(--mono)',
              fontSize: 12, color: 'var(--muted2)', outline: 'none',
            }}
          >
            {['general', 'work', 'personal', 'research', 'code'].map(c => (
              <option key={c} value={c}>{c}</option>
            ))}
          </select>
          <button
            onClick={() => knowledgeInputRef.current?.click()}
            disabled={uploadingFile}
            style={{
              padding: '8px 16px', borderRadius: 6,
              background: 'var(--orange)', border: 'none',
              color: '#000', fontFamily: 'var(--mono)', fontSize: 12,
              fontWeight: 600, cursor: 'pointer',
              opacity: uploadingFile ? 0.5 : 1,
            }}
          >
            {uploadingFile ? 'Processing…' : '+ Upload File'}
          </button>
          <input
            ref={knowledgeInputRef}
            type="file" accept=".txt,.md,.pdf,.epub,.markdown"
            style={{ display: 'none' }}
            onChange={handleKnowledgeUpload}
          />
        </div>
        <div style={{ fontSize: 10, color: 'var(--muted)', fontFamily: 'var(--mono)', marginBottom: 12 }}>
          Supports PDF, EPUB, TXT, MD · max 50 MB · processed locally
        </div>

        {/* File list */}
        {knowledgeFiles.length === 0 ? (
          <div style={{ textAlign: 'center', padding: '24px 0', color: 'var(--muted)', fontFamily: 'var(--mono)', fontSize: 11 }}>
            No files in knowledge base yet
          </div>
        ) : (
          knowledgeFiles.map((f: any) => {
            const fmt      = FORMAT_COLORS[f.format] || FORMAT_COLORS['txt']
            const sizePart = f.fileSizeMB  ? `${f.fileSizeMB} MB` : null
            const wordPart = f.wordCount   ? `${f.wordCount.toLocaleString()} words` : null
            const pagePart = f.pageCount   ? `${f.pageCount} pp` : null
            const meta     = [f.category, f.chunkCount + ' chunks', wordPart, pagePart, sizePart].filter(Boolean).join(' · ')

            return (
              <div key={f.id} style={{
                background: 'var(--bg2)', border: '1px solid var(--border)',
                borderRadius: 6, padding: '8px 12px', marginBottom: 6,
                display: 'flex', alignItems: 'center', gap: 10,
              }}>
                {/* Format badge */}
                <div style={{
                  background: fmt.bg, color: fmt.text,
                  borderRadius: 4, padding: '2px 6px',
                  fontFamily: 'var(--mono)', fontSize: 9,
                  fontWeight: 700, letterSpacing: '0.05em', flexShrink: 0,
                }}>
                  {fmt.label}
                </div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 11, color: 'var(--text)', fontFamily: 'var(--mono)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {f.originalName || f.filename}
                  </div>
                  <div style={{ fontSize: 9, color: 'var(--muted)', fontFamily: 'var(--mono)', marginTop: 2 }}>
                    {meta}
                  </div>
                </div>
                <button onClick={() => handleKnowledgeDelete(f.id)} style={{
                  background: 'transparent', border: '1px solid rgba(239,68,68,0.3)',
                  borderRadius: 4, padding: '2px 8px',
                  color: 'var(--red)', fontFamily: 'var(--mono)', fontSize: 10, cursor: 'pointer',
                }}>
                  ✕
                </button>
              </div>
            )
          })
        )}
      </SettingsSection>

      <SettingsSection title="Import Data">
        {/* ChatGPT import */}
        <div style={{ marginBottom: 20 }}>
          <div style={{ fontSize: 11, color: 'var(--text)', fontFamily: 'var(--mono)', fontWeight: 600, marginBottom: 4 }}>
            Import from ChatGPT
          </div>
          <div style={{ fontSize: 10, color: 'var(--muted)', fontFamily: 'var(--mono)', marginBottom: 8, lineHeight: 1.6 }}>
            ChatGPT → Settings → Data Controls → Export Data. Download the ZIP, extract it,
            then paste the path to conversations.json below.
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <input
              type="text"
              id="chatgpt-import-path"
              placeholder="C:\Users\you\Downloads\chatgpt-export\conversations.json"
              style={{
                flex: 1, background: 'var(--bg2)', border: '1px solid var(--border2)',
                borderRadius: 6, padding: '8px 10px', fontFamily: 'var(--mono)',
                fontSize: 11, color: 'var(--text)', outline: 'none',
              }}
            />
            <button
              onClick={async () => {
                const el = document.getElementById('chatgpt-import-path') as HTMLInputElement
                const filePath = el?.value?.trim()
                if (!filePath) return
                try {
                  const res = await fetch('/api/import/chatgpt', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ filePath }),
                  })
                  const r = await res.json()
                  if (!res.ok) { alert(`Error: ${r.error || 'Import failed'}`); return }
                  alert(`Imported ${r.conversationsImported} conversations${r.errors?.length > 0 ? `\n${r.errors.length} error(s)` : ''}`)
                } catch { alert('Import failed — check the server is running') }
              }}
              style={{
                padding: '8px 14px', borderRadius: 6, background: 'var(--orange)',
                border: 'none', color: '#000', fontFamily: 'var(--mono)',
                fontSize: 11, fontWeight: 600, cursor: 'pointer', whiteSpace: 'nowrap',
              }}
            >
              Import ChatGPT
            </button>
          </div>
        </div>

        {/* OpenClaw import */}
        <div>
          <div style={{ fontSize: 11, color: 'var(--text)', fontFamily: 'var(--mono)', fontWeight: 600, marginBottom: 4 }}>
            Import from OpenClaw
          </div>
          <div style={{ fontSize: 10, color: 'var(--muted)', fontFamily: 'var(--mono)', marginBottom: 8, lineHeight: 1.6 }}>
            Paste the path to your OpenClaw workspace directory (usually ~/.openclaw/).
            All .md files are ingested; memory and lesson files are also written to Aiden&apos;s memory.
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <input
              type="text"
              id="openclaw-import-path"
              placeholder="C:\Users\you\.openclaw"
              style={{
                flex: 1, background: 'var(--bg2)', border: '1px solid var(--border2)',
                borderRadius: 6, padding: '8px 10px', fontFamily: 'var(--mono)',
                fontSize: 11, color: 'var(--text)', outline: 'none',
              }}
            />
            <button
              onClick={async () => {
                const el = document.getElementById('openclaw-import-path') as HTMLInputElement
                const directoryPath = el?.value?.trim()
                if (!directoryPath) return
                try {
                  const res = await fetch('/api/import/openclaw', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ directoryPath }),
                  })
                  const r = await res.json()
                  if (!res.ok) { alert(`Error: ${r.error || 'Import failed'}`); return }
                  alert(`Imported ${r.conversationsImported} files, ${r.memoriesExtracted} memories${r.errors?.length > 0 ? `\n${r.errors.length} error(s)` : ''}`)
                } catch { alert('Import failed — check the server is running') }
              }}
              style={{
                padding: '8px 14px', borderRadius: 6, background: 'var(--orange)',
                border: 'none', color: '#000', fontFamily: 'var(--mono)',
                fontSize: 11, fontWeight: 600, cursor: 'pointer', whiteSpace: 'nowrap',
              }}
            >
              Import OpenClaw
            </button>
          </div>
        </div>
      </SettingsSection>
    </div>
  )
}

// ── NavBar ────────────────────────────────────────────────────

function ModelControl() {
  const {
    activeModel, activeProvider, runtimeConnection,
    setSettingsOpen, setSettingsTab, capabilities,
  } = useDevOS()
  const available = capabilities?.modelSwitch.available === true
  return (
    <button
      type="button"
      className="model-control"
      aria-label={`Model: ${activeModel || 'not configured'}`}
      title={available ? 'Open model controls' : (capabilities?.modelSwitch.reason || 'Managed by the Aiden runtime')}
      onClick={() => { setSettingsTab('model'); setSettingsOpen(true) }}
    >
      <span className={`connection-dot is-${runtimeConnection}`} aria-hidden="true" />
      <span className="model-control-copy">
        <strong>{activeModel || 'No model'}</strong>
        <small>{activeProvider || 'No provider'}</small>
      </span>
      <span aria-hidden="true">⌄</span>
    </button>
  )
}

function NavBar() {
  const {
    isExecuting,
    setSettingsOpen, historyOpen, setHistoryOpen,
    runtimeConnection, executionAvailable, executionQueue, activeJobs, presence, openWorkbenchDestination,
  } = useDevOS()
  const runningCount = foregroundExecutionCount(activeJobs)
  const runtimeReady = runtimeConnection === 'connected' && executionAvailable
  const attentionCount = presence?.enabled
    ? presence.needsYou.length
    : activeJobs.filter((job) => ['approval_required', 'blocked', 'paused', 'state_unknown'].includes(job.status)).length

  return (
    <nav className="workbench-topbar" style={{
      height: 48, display: 'flex', alignItems: 'center',
      justifyContent: 'space-between', padding: '0 16px',
      background: 'var(--topbar)', backdropFilter: 'blur(12px)',
      borderBottom: '1px solid var(--border)', flexShrink: 0, zIndex: 100,
    }}>
      {/* Brand */}
      <div className="workbench-brand" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        <button
          type="button"
          className="nav-btn"
          aria-label={historyOpen ? 'Collapse sidebar' : 'Expand sidebar'}
          title={historyOpen ? 'Collapse sidebar' : 'Expand sidebar'}
          onClick={() => setHistoryOpen((open) => !open)}
          style={{ width: 28, height: 28, border: '1px solid var(--border)', borderRadius: 7, background: 'transparent', color: 'var(--muted3)', cursor: 'pointer' }}
        ><ProductIcon name={historyOpen ? 'chevron-left' : 'menu'} size={16} /></button>
        <AidenMark size={28} />
        <span style={{ fontSize: 14, color: 'var(--text)', fontWeight: 650, fontFamily: 'var(--sans)' }}>
          Aiden
        </span>
      </div>

      {attentionCount > 0 ? (
        <button
          type="button"
          className="topbar-work-state is-actionable"
          aria-label="Open work that needs attention"
          onClick={() => openWorkbenchDestination({ view: 'activity' })}
        >
          {attentionCount} {attentionCount === 1 ? 'needs' : 'need'} you
          {executionQueue.pending > 0 ? ` · ${executionQueue.pending} queued` : ''}
        </button>
      ) : (
        <button
          type="button"
          className="topbar-work-state"
          aria-label={runtimeReady ? 'Open Active Work' : 'Open readiness settings'}
          onClick={() => {
            if (runtimeReady) openWorkbenchDestination({ view: 'activity' })
            else openWorkbenchDestination({ settings: 'runtime' })
          }}
          style={{ color: runningCount > 0 ? 'var(--blue)' : runtimeReady ? 'var(--muted3)' : 'var(--orange)' }}
        >
          {!runtimeReady
            ? 'Setup needed'
            : runningCount > 0 ? `In progress · ${runningCount}` : 'Ready'}
          {executionQueue.pending > 0 ? ` · ${executionQueue.pending} queued` : ''}
        </button>
      )}

      {/* Controls */}
      <div className="workbench-topbar-actions" style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
        <ModelControl />
        <ExportButton />
        <div style={{ width: 1, height: 20, background: 'var(--border2)', margin: '0 4px' }} />
        <NavBtn onClick={() => setSettingsOpen(true)} title="Settings"><ProductIcon name="settings" size={17} /></NavBtn>
      </div>
    </nav>
  )
}

// ── HistorySidebar ────────────────────────────────────────────

function HistorySidebar() {
  const {
    conversations, currentConvId, startNewChat, loadConversation, selectActiveJob,
    activeJobs, historyOpen, setHistoryOpen, mainView, openWorkbenchDestination,
  } = useDevOS()

  const grouped = useMemo(() => groupDurableHistory(conversations), [conversations])
  const [account, setAccount] = useState<Awaited<ReturnType<typeof aiden.accountAction>> | null>(null)
  const [testPlan, setTestPlan] = useState<string | null>(null)
  useEffect(() => {
    let current = true
    const refresh = () => {
      void aiden.accountAction('status')
        .then(value => {
          if (!current) return
          setAccount(value)
          if (value.state === 'linked' && value.portal?.startsWith('https://127.0.0.1:')) {
            void aiden.loadManagedTestOverview().then(overview => {
              if (current) setTestPlan(aiden.managedPlanLabel(overview))
            }).catch(() => { if (current) setTestPlan(null) })
          } else setTestPlan(null)
        })
        .catch(() => { if (current) setAccount(null) })
    }
    const accountChanged = (event: Event) => setAccount((event as CustomEvent<Awaited<ReturnType<typeof aiden.accountAction>>>).detail)
    const planChanged = (event: Event) => setTestPlan((event as CustomEvent<string>).detail)
    refresh()
    window.addEventListener('focus', refresh)
    window.addEventListener('aiden-account-changed', accountChanged)
    window.addEventListener('aiden-plan-changed', planChanged)
    return () => {
      current = false
      window.removeEventListener('focus', refresh)
      window.removeEventListener('aiden-account-changed', accountChanged)
      window.removeEventListener('aiden-plan-changed', planChanged)
    }
  }, [])

  const openSettings = (tab: import('../lib/workbenchNavigation').WorkbenchSettingsSection) => {
    openWorkbenchDestination({ settings: tab })
    if (window.matchMedia('(max-width: 620px)').matches) setHistoryOpen(false)
  }

  const openView = (view: MainView) => {
    openWorkbenchDestination({ view })
    if (window.matchMedia('(max-width: 620px)').matches) setHistoryOpen(false)
  }

  if (!historyOpen) return (
    <aside className="history-sidebar sidebar-rail" aria-label="Collapsed navigation">
      <button type="button" className="rail-brand" title="Aiden Workbench" aria-label="Aiden Workbench"><AidenMark size={36} /></button>
      <button type="button" className="rail-action is-primary" title="New Chat" aria-label="New Chat" onClick={startNewChat}><ProductIcon name="plus" /></button>
      <button type="button" className={mainView === 'chat' ? 'rail-action is-active' : 'rail-action'} title="Home" aria-label="Home" onClick={() => openView('chat')}><ProductIcon name="home" /></button>
      <button type="button" className={mainView === 'activity' ? 'rail-action is-active' : 'rail-action'} title={`Active Work (${activeJobs.length})`} aria-label="Active Work" onClick={() => openView('activity')}><ProductIcon name="work" /></button>
      <button type="button" className={mainView === 'connections' || mainView === 'apps' ? 'rail-action is-active' : 'rail-action'} title="Connections" aria-label="Connections" onClick={() => openView('connections')}><ProductIcon name="apps" /></button>
      <button type="button" className={mainView === 'content-studio' ? 'rail-action is-active' : 'rail-action'} title="Content Studio" aria-label="Content Studio" onClick={() => openView('content-studio')}><ProductIcon name="file" /></button>
      <button type="button" className={mainView === 'skills' ? 'rail-action is-active' : 'rail-action'} title="Skills & Tools" aria-label="Skills & Tools" onClick={() => openView('skills')}><ProductIcon name="sparkles" /></button>
      <button type="button" className={mainView === 'brain' ? 'rail-action is-active' : 'rail-action'} title="Brain" aria-label="Brain" onClick={() => openView('brain')}><ProductIcon name="brain" /></button>
      <button type="button" className={mainView === 'automations' ? 'rail-action is-active' : 'rail-action'} title="Automations" aria-label="Automations" onClick={() => openView('automations')}><ProductIcon name="automation" /></button>
      <button type="button" className={mainView === 'artifacts' ? 'rail-action is-active' : 'rail-action'} title="Artifacts" aria-label="Artifacts" onClick={() => openView('artifacts')}><ProductIcon name="artifact" /></button>
      <span className="rail-spacer" />
      <button type="button" className="rail-action" title="Settings" aria-label="Settings" onClick={() => openSettings('runtime')}><ProductIcon name="settings" /></button>
    </aside>
  )

  return (
    <aside className="history-sidebar" style={{
      overflow: 'hidden', borderRight: '1px solid var(--border)',
      background: 'var(--bg1)', display: 'flex', flexDirection: 'column',
    }}>
      <button onClick={startNewChat} style={{
        margin: 12, padding: '8px 14px', borderRadius: 6,
        background: 'transparent', border: '1px solid var(--border2)',
        color: 'var(--text2)', fontFamily: 'var(--sans)', fontSize: 13,
        cursor: 'pointer', textAlign: 'left', transition: 'all 0.15s',
        display: 'flex', alignItems: 'center', gap: 8,
      }}>
        <ProductIcon name="plus" size={16} /> New Chat
        <span style={{ marginLeft: 'auto', fontSize: 10, color: 'var(--muted)' }}>Ctrl+K</span>
      </button>

      <nav className="sidebar-nav" aria-label="Workbench surfaces">
        <button type="button" className={mainView === 'chat' ? 'is-active' : ''} onClick={() => openView('chat')}><span><ProductIcon name="home" size={16} /></span>Home</button>
        <button type="button" className={mainView === 'activity' ? 'is-active' : ''} onClick={() => openView('activity')}><span><ProductIcon name="work" size={16} /></span>Active Work{activeJobs.length > 0 && <small>{activeJobs.length}</small>}</button>
        <button type="button" className={mainView === 'connections' || mainView === 'apps' ? 'is-active' : ''} onClick={() => openView('connections')}><span><ProductIcon name="apps" size={16} /></span>Connections</button>
        <button type="button" className={mainView === 'content-studio' ? 'is-active' : ''} onClick={() => openView('content-studio')}><span><ProductIcon name="file" size={16} /></span>Content Studio</button>
        <button type="button" className={mainView === 'skills' ? 'is-active' : ''} onClick={() => openView('skills')}><span><ProductIcon name="sparkles" size={16} /></span>Skills &amp; Tools</button>
        <button type="button" className={mainView === 'brain' ? 'is-active' : ''} onClick={() => openView('brain')}><span><ProductIcon name="brain" size={16} /></span>Brain</button>
        <button type="button" className={mainView === 'automations' ? 'is-active' : ''} onClick={() => openView('automations')}><span><ProductIcon name="automation" size={16} /></span>Automations</button>
        <button type="button" className={mainView === 'artifacts' ? 'is-active' : ''} onClick={() => openView('artifacts')}><span><ProductIcon name="artifact" size={16} /></span>Artifacts</button>
      </nav>

      <div style={{ flex: 1, overflowY: 'auto', padding: '0 8px' }}>
        {activeJobs.length > 0 && (
          <details className="sidebar-work-summary" open={mainView === 'chat' || mainView === 'activity'}>
            <summary>Active Work <span>{activeJobs.length}</span></summary>
            {activeJobs.slice(0, 3).map((job) => (
              <button key={job.jobId} onClick={() => selectActiveJob(job)} style={{
                display: 'block', width: '100%', padding: '4px', border: 'none', background: 'transparent',
                color: 'var(--text2)', fontFamily: 'var(--sans)', fontSize: 12, textAlign: 'left', cursor: 'pointer',
              }}>
                <span style={{ color: job.status === 'approval_required' ? 'var(--orange)' : job.status === 'blocked' ? 'var(--red)' : 'var(--blue)' }}>●</span>{' '}
                <span style={{ display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {job.title || job.jobId.slice(0, 18)}
                </span>
                <span className="sidebar-work-detail" style={{ color: 'var(--muted3)', marginTop: 2 }}>
                  {presentRuntimeDetail(job.statusDetail, job.status)}
                </span>
              </button>
            ))}
            <button className="sidebar-view-all" type="button" onClick={() => openView('activity')}>View all work &amp; details →</button>
          </details>
        )}
        {(Object.entries(grouped) as [string, Conversation[]][]).map(([group, convs]) => convs.length > 0 && (
          <div key={group}>
            <div style={{
              padding: '14px 8px 6px', fontSize: 11,
              color: 'var(--muted3)', textTransform: 'uppercase',
              letterSpacing: '0.08em', fontFamily: 'var(--sans)',
            }}>
              {group === 'completed' ? 'Completed' : 'Recent'}
            </div>
            {convs.map(conv => (
              <button key={conv.id} onClick={() => loadConversation(conv.id)} style={{
                display: 'flex', alignItems: 'center', gap: 4,
                width: '100%', textAlign: 'left',
                padding: '7px 10px', borderRadius: 5, marginBottom: 2,
                background: currentConvId === conv.id ? 'var(--bg2)' : 'transparent',
                border: 'none',
                borderLeft: `2px solid ${currentConvId === conv.id ? 'var(--orange)' : 'transparent'}`,
                color: currentConvId === conv.id ? 'var(--text)' : 'var(--muted2)',
                fontFamily: 'var(--sans)', fontSize: 12, cursor: 'pointer',
                transition: 'all 0.15s', overflow: 'hidden',
              }}>
                <span style={{ overflow: 'hidden', minWidth: 0, flex: 1 }}>
                  <span style={{ display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{conv.title.slice(0, 32)}{conv.title.length > 32 ? '...' : ''}</span>
                  <small style={{ display: 'block', marginTop: 2, color: 'var(--muted)' }}>{new Date(conv.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</small>
                  {conv.status && <small style={{ display: 'block', marginTop: 2, color: 'var(--muted)' }}>{presentRuntimeStatus(conv.status).label}</small>}
                </span>
                {conv.channels && conv.channels.length > 1 && (
                  <span className="cross-channel-badge" title={`Started on ${conv.channels[0]}`}>
                    📱→🖥️
                  </span>
                )}
                {typeof conv.depth === 'number' && conv.depth > 0 && (
                  <span className="lineage-badge" title={`Compression depth ${conv.depth}`} style={{
                    fontSize: 9, color: 'var(--muted)', fontFamily: 'var(--mono)',
                  }}>
                    ↳ {conv.depth}
                  </span>
                )}
              </button>
            ))}
          </div>
        ))}
        {conversations.length === 0 && (
          <div style={{ padding: 16, fontSize: 11, color: 'var(--muted)', textAlign: 'center', fontFamily: 'var(--mono)' }}>
            No conversations yet
          </div>
        )}
      </div>

      <div className="sidebar-secondary-nav">
        <button type="button" onClick={() => openSettings('pro')}>
          <span><ProductIcon name="settings" size={16} /></span>
          <span className="sidebar-account-label">{account?.state === 'linked' && testPlan ? (testPlan === 'Free' ? 'Free · Upgrade to Pro' : testPlan) : account?.state === 'linked' ? 'Account linked' : 'Upgrade to Pro'}</span>
          {account?.portal?.startsWith('https://127.0.0.1:') && <small>TEST</small>}
        </button>
        <button type="button" onClick={() => openSettings('runtime')}><span><ProductIcon name="settings" size={16} /></span>Settings</button>
      </div>
    </aside>
  )
}

// ── EmptyState ────────────────────────────────────────────────

function EmptyState() {
  const { setInput, openWorkbenchDestination } = useDevOS()
  const [readinessItems, setReadinessItems] = useState<aiden.SystemReadinessItem[]>([])
  useEffect(() => {
    let current = true
    void aiden.loadSystemReadiness()
      .then((readiness) => { if (current) setReadinessItems(readiness.items) })
      .catch(() => { /* starters stay honest and route unavailable features to setup */ })
    return () => { current = false }
  }, [])
  const suggestions = projectStarterActions(readinessItems).filter(suggestion => suggestion.id !== 'research')
  const starterIcons: Record<string, ProductIconName> = {
    codebase: 'code', research: 'search', browser: 'browser', apps: 'apps',
  }
  return (
    <div className="workbench-home">
      <div className="workbench-home-mark" aria-hidden="true"><AidenMark size={64} /></div>
      <div className="workbench-home-copy">
        <h1>What should Aiden take care of?</h1>
          <p>Describe the outcome you want to achieve.</p>
      </div>
      <div className="starter-workflows">
        {suggestions.map((suggestion) => (
          <button key={suggestion.id} title={suggestion.detail} onClick={() => {
            if (suggestion.available) setInput(suggestion.prompt)
            else if (suggestion.setup) openWorkbenchDestination(suggestion.setup)
          }}>
            <span className="starter-icon"><ProductIcon name={starterIcons[suggestion.id]} size={19} /></span>
            <span className="starter-copy"><strong>{suggestion.title}</strong><small>{suggestion.detail}</small></span>
            <span className={suggestion.available ? 'starter-state' : 'starter-state needs-setup'}>
              <small>{suggestion.available ? 'Ready' : 'Setup required'}</small>
              <strong>{suggestion.available ? 'Start' : 'Set up'} <span aria-hidden="true">→</span></strong>
            </span>
          </button>
        ))}
      </div>
    </div>
  )
}

// ── PlusMenu ──────────────────────────────────────────────────

function PlusMenu() {
  const {
    plusMenuOpen, setPlusMenuOpen,
    miniPrompt, setMiniPrompt,
    miniPromptValue, setMiniPromptValue, submitMiniPrompt,
    kbInputRef, setInput, openWorkbenchDestination,
  } = useDevOS()
  const [readinessItems, setReadinessItems] = useState<aiden.SystemReadinessItem[]>([])
  const [capabilityQuery, setCapabilityQuery] = useState('')
  const menuRef = useRef<HTMLDivElement>(null)
  const restoreFocusRef = useRef<HTMLElement | null>(null)

  useEffect(() => {
    if (!plusMenuOpen) return
    let current = true
    void aiden.loadSystemReadiness()
      .then((readiness) => { if (current) setReadinessItems(readiness.items) })
      .catch(() => { /* unavailable actions remain setup-aware */ })
    return () => { current = false }
  }, [plusMenuOpen])

  useEffect(() => {
    if (!plusMenuOpen) return
    restoreFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const focusableItems = () => Array.from(
      menuRef.current?.querySelectorAll<HTMLElement>('input, button') ?? [],
    ).filter((item) => !item.hasAttribute('disabled'))
    const focusFrame = window.requestAnimationFrame(() => focusableItems()[0]?.focus())
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        setMiniPrompt(null)
        setMiniPromptValue('')
        setPlusMenuOpen(false)
        return
      }
      if (event.key === 'Tab') {
        const items = focusableItems(); const first = items[0], last = items.at(-1)
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus() }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus() }
        return
      }
      if (document.activeElement instanceof HTMLInputElement && ['Home', 'End', 'ArrowUp'].includes(event.key)) return
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
      const items = focusableItems()
      if (items.length === 0) return
      event.preventDefault()
      const current = items.indexOf(document.activeElement as HTMLElement)
      const next = event.key === 'Home' ? 0
        : event.key === 'End' ? items.length - 1
          : event.key === 'ArrowDown' ? (current + 1 + items.length) % items.length
            : (current - 1 + items.length) % items.length
      items[next]?.focus()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      window.cancelAnimationFrame(focusFrame)
      document.removeEventListener('keydown', onKeyDown)
      restoreFocusRef.current?.focus()
      restoreFocusRef.current = null
    }
  }, [plusMenuOpen, setMiniPrompt, setMiniPromptValue, setPlusMenuOpen])

  if (!plusMenuOpen) return null

  const browserReady = readinessItems.find((item) => item.id === 'browser')?.ready === true
  const appsReady = readinessItems.find((item) => item.id === 'apps')?.ready === true

  const PLUS_MENU: MenuItem[] = [
    {
      id: 'upload',
      icon: 'paperclip',
      label: 'Attach files',
      description: 'Add documents or files to this request.',
      available: true,
      action: () => { kbInputRef.current?.click(); setPlusMenuOpen(false) },
    },
    {
      id: 'websearch', icon: 'search', label: 'Quick web search',
      description: 'Find current information and return a concise answer.', available: true,
      action: () => { setMiniPrompt({ type: 'websearch', placeholder: 'What should Aiden search for?' }) },
    },
    {
      id: 'deepresearch', icon: 'sparkles', label: 'Deep research',
      description: 'Compare sources and produce a structured brief.', available: true,
      action: () => { setMiniPrompt({ type: 'research', placeholder: 'What should Aiden research?' }) },
    },
    {
      id: 'browser', icon: 'browser', label: 'Use browser',
      description: browserReady ? 'Work in a browser with visible actions.' : 'Browser setup is required first.',
      available: browserReady,
      action: () => {
        if (browserReady) { setInput('Use my browser to '); setPlusMenuOpen(false) }
        else openWorkbenchDestination({ settings: 'runtime' })
      },
    },
    {
      id: 'apps', icon: 'apps', label: 'Use Apps',
      description: appsReady ? 'Work with a connected account.' : 'Connect an app before using this action.',
      available: appsReady,
      action: () => {
        if (appsReady) { setInput('Use my connected app to '); setPlusMenuOpen(false) }
        else openWorkbenchDestination({ view: 'apps' })
      },
    },
  ]

  return (
    <>
      {/* Backdrop */}
      <div
        onClick={() => { setPlusMenuOpen(false); setMiniPrompt(null) }}
        style={{ position: 'fixed', inset: 0, zIndex: 90 }}
      />

      <div ref={menuRef} className="composer-action-menu" role="dialog" aria-modal="true" aria-label="Add to this request">
        <div className="composer-action-menu-header"><strong>Add to this request</strong><span>Find an action or open setup. Browsing does not grant access.</span></div>
        <label className="composer-capability-search"><span className="sr-only">Search actions and capabilities</span><input type="search" value={capabilityQuery} onChange={event => setCapabilityQuery(event.target.value)} placeholder="Search apps, MCP, skills, Brain…" /></label>
        {PLUS_MENU.filter(item => `${item.label} ${item.description}`.toLowerCase().includes(capabilityQuery.trim().toLowerCase())).map((item) => (
          <button key={item.id} type="button" className="composer-action-item" onClick={item.action}>
            <span className="composer-action-icon"><ProductIcon name={item.icon} size={18} /></span>
            <span><strong>{item.label}</strong><small>{item.description}</small></span>
            {!item.available ? <em>Setup required</em> : null}
          </button>
        ))}
        <div className="composer-action-menu-header"><strong>Connections & capabilities</strong><span>Setup and status · no task is started</span></div>
        {searchProductFeatures(capabilityQuery).map(feature => <button key={feature.id} type="button" className="composer-action-item" aria-label={`Open ${feature.title}`} onClick={() => {
          setPlusMenuOpen(false); setMiniPrompt(null); setCapabilityQuery(''); openWorkbenchDestination(feature.destination)
        }}>
          <span className="composer-action-icon"><ProductIcon name={feature.category === 'apps' ? 'apps' : feature.category === 'messaging' ? 'mail' : feature.category === 'tools' ? 'code' : 'work'} size={18} /></span>
          <span><strong>{feature.title}</strong><small>{feature.setupNote}</small></span><em>Open</em>
        </button>)}
        {capabilityQuery.trim() && searchProductFeatures(capabilityQuery).length === 0 && !PLUS_MENU.some(item => `${item.label} ${item.description}`.toLowerCase().includes(capabilityQuery.trim().toLowerCase())) && <p role="status">No matching actions or capabilities.</p>}
        {miniPrompt && (
          <form className="composer-action-prompt" onSubmit={(event) => { event.preventDefault(); submitMiniPrompt() }}>
            <label htmlFor="composer-action-query">{miniPrompt.type === 'research' ? 'Deep research' : 'Quick web search'}</label>
            <input
              id="composer-action-query"
              autoFocus
              value={miniPromptValue}
              onChange={event => setMiniPromptValue(event.target.value)}
              onKeyDown={event => {
                if (event.key === 'Escape') { setMiniPrompt(null); setMiniPromptValue('') }
              }}
              placeholder={miniPrompt.placeholder}
            />
            <ProductButton variant="primary" type="submit" disabled={!miniPromptValue.trim()}>Start</ProductButton>
          </form>
        )}
      </div>
    </>
  )
}

// ── ChatPanel ─────────────────────────────────────────────────

function ArtifactPreviewDrawer({ artifact, onClose }: { artifact: aiden.WorkbenchArtifact; onClose: () => void }) {
  const [preview, setPreview] = useState<{
    url?: string; svg?: string; text?: string; truncated?: boolean; download?: boolean; error?: string
  } | null>(null)
  const [opening, setOpening] = useState(true)

  useEffect(() => () => { if (preview?.url) URL.revokeObjectURL(preview.url) }, [preview?.url])
  useEffect(() => {
    let current = true
    setOpening(true)
    setPreview(null)
    void aiden.loadArtifactContent(artifact.id).then(async (content) => {
      if (!current) return
      const presentation = artifactPresentationForMime(content.mime)
      if (presentation === 'svg') setPreview({ svg: await content.blob.text() })
      else if (presentation === 'image') setPreview({ url: URL.createObjectURL(content.blob) })
      else if (presentation === 'text') {
        const value = await content.blob.text()
        const previewLimit = 200_000
        setPreview({ text: value.slice(0, previewLimit), truncated: value.length > previewLimit })
      } else setPreview({ url: URL.createObjectURL(content.blob), download: true })
    }).catch((error) => {
      if (current) setPreview({ error: artifactUnavailableMessage(error) })
    }).finally(() => { if (current) setOpening(false) })
    return () => { current = false }
  }, [artifact.id])

  return (
    <aside className="artifact-preview-drawer" aria-label={`${artifact.name} preview`} aria-busy={opening}>
      <header><div><span className="eyebrow">Artifact preview</span><h3>{artifact.name}</h3></div><ProductButton variant="icon" onClick={onClose} aria-label="Close preview"><ProductIcon name="close" /></ProductButton></header>
      <div className="artifact-preview-meta">{artifactMeta(artifact).map((value) => <span key={value}>{value}</span>)}</div>
      <div className="artifact-preview-body">
        {opening && <div className="workspace-empty-state"><strong>Opening file</strong><span>Reading the durable artifact.</span></div>}
        {preview?.url && !preview.download && <img className="artifact-preview" src={preview.url} alt={artifact.name} />}
        {preview?.svg && <iframe className="artifact-preview" title={`${artifact.name} preview`} sandbox="" srcDoc={preview.svg} />}
        {preview?.text !== undefined && <pre className="artifact-text-preview"><code>{preview.text}</code>{preview.truncated ? '\n… preview truncated' : ''}</pre>}
        {preview?.download && preview.url && <div className="workspace-empty-state"><strong>Preview is not available for this file type</strong><a className="artifact-download" href={preview.url} download={artifact.name}>Download {artifact.name}</a></div>}
        {preview?.error && <div className="workspace-empty-state" role="alert"><strong>File is unavailable</strong><span>{preview.error}</span></div>}
      </div>
    </aside>
  )
}

function ArtifactCard({ artifact, onPreview }: { artifact: aiden.WorkbenchArtifact; onPreview: () => void }) {
  return (
    <button type="button" onClick={onPreview} className="artifact-card-button">
      <span className="artifact-file-icon" aria-hidden="true"><ProductIcon name="file" /></span>
      <span style={{ minWidth: 0, flex: 1 }}>
        <strong>{artifact.name}</strong>
        <small>{artifactMeta(artifact).join(' · ')}</small>
        {artifact.runId !== null ? <small>Source task · Run {artifact.runId}</small> : null}
      </span>
      <span>Preview</span>
    </button>
  )
}

function ArtifactsView() {
  const [artifacts, setArtifacts] = useState<aiden.WorkbenchArtifact[]>([])
  const [view, setView] = useState<'recent' | 'job' | 'type'>('recent')
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState<aiden.WorkbenchArtifact | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)

  const reload = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const rows = await aiden.listArtifacts()
      setArtifacts([...rows].sort((left, right) => right.createdAt - left.createdAt))
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Artifacts are unavailable')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { void reload() }, [reload])

  const visibleArtifacts = useMemo(() => {
    const normalized = query.trim().toLowerCase()
    return normalized ? artifacts.filter((artifact) => [artifact.name, artifact.kind, artifact.tool].some((value) => value.toLowerCase().includes(normalized))) : artifacts
  }, [artifacts, query])

  const grouped = useMemo(() => {
    const group = (keyOf: (artifact: aiden.WorkbenchArtifact) => string) => {
      const result = new Map<string, aiden.WorkbenchArtifact[]>()
      for (const artifact of visibleArtifacts) {
        const key = keyOf(artifact)
        result.set(key, [...(result.get(key) ?? []), artifact])
      }
      return Array.from(result.entries())
    }
    return {
      job: group((artifact) => artifact.runId === null ? `session:${artifact.sessionId}` : `run:${artifact.runId}`),
      type: group((artifact) => artifact.kind || 'file'),
    }
  }, [visibleArtifacts])

  const renderGroups = (groups: Array<[string, aiden.WorkbenchArtifact[]]>, label: (key: string, index: number) => string) => (
    <div className="artifact-group-list">
      {groups.map(([key, rows], index) => (
        <section className="artifact-group" key={key}>
          <h3>{label(key, index)} <span>{rows.length}</span></h3>
          <div className="artifact-gallery">
            {rows.map((artifact) => <ArtifactCard key={artifact.id} artifact={artifact} onPreview={() => setSelected(artifact)} />)}
          </div>
        </section>
      ))}
    </div>
  )

  return (
    <section className="workspace-surface" aria-labelledby="artifacts-title">
      <header className="workspace-surface-header">
        <div>
          <span className="eyebrow">Durable results</span>
          <h2 id="artifacts-title">Artifacts</h2>
          <p>Artifacts are files and outputs Aiden created for you. Preview them without losing their source task.</p>
        </div>
        <button type="button" className="nav-btn" onClick={() => { void reload() }} disabled={loading}>Refresh</button>
      </header>

      <div className="artifact-view-tabs" role="tablist" aria-label="Group artifacts">
        {([['recent', 'Recent'], ['job', 'By Job'], ['type', 'Type']] as const).map(([key, label]) => (
          <button key={key} type="button" role="tab" aria-selected={view === key} className={view === key ? 'is-active' : ''} onClick={() => setView(key)}>{label}</button>
        ))}
        <label className="artifact-search"><span className="sr-only">Search artifacts</span><ProductIcon name="search" size={15} /><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search artifacts" /></label>
        <span>{visibleArtifacts.length}</span>
      </div>

      {error ? (
        <div className="workspace-empty-state" role="alert"><strong>Artifacts need attention</strong><span>{error}</span></div>
      ) : loading ? (
        <div className="workspace-empty-state"><strong>Loading artifacts</strong><span>Reading the durable artifact index.</span></div>
      ) : artifacts.length === 0 ? (
        <div className="workspace-empty-state">
          <strong>No artifacts yet</strong>
          <span>Files produced by completed work will appear here after durable verification.</span>
        </div>
      ) : visibleArtifacts.length === 0 ? (
        <div className="workspace-empty-state"><strong>No matching artifacts</strong><span>Try a different file name, type, or source.</span></div>
      ) : view === 'recent' ? (
        <div className="artifact-gallery">
          {visibleArtifacts.slice(0, 24).map((artifact) => <ArtifactCard key={artifact.id} artifact={artifact} onPreview={() => setSelected(artifact)} />)}
        </div>
      ) : view === 'job' ? (
        renderGroups(grouped.job, (_key, index) => `Work ${index + 1}`)
      ) : (
        renderGroups(grouped.type, (key) => key.replace(/_/g, ' '))
      )}
      {selected ? <ArtifactPreviewDrawer artifact={selected} onClose={() => setSelected(null)} /> : null}
    </section>
  )
}

function AppWorkflowForm({ accounts }: { accounts: aiden.WorkbenchConnectedAccount[] }) {
  const { openWorkbenchDestination } = useDevOS()
  const [accountId, setAccountId] = useState('')
  const [actions, setActions] = useState<aiden.WorkbenchAppAction[]>([])
  const [actionId, setActionId] = useState('')
  const [preview, setPreview] = useState<aiden.WorkbenchAppPreview | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState<string | null>(null)
  const formRef = useRef<HTMLFormElement>(null)
  const creationRequest = useRef<string | null>(null)
  const selected = actions.find(action => action.actionId === actionId)
  const properties = (selected?.inputSchema.properties ?? {}) as Record<string, { type?: string; description?: string; enum?: unknown[] }>
  const required = Array.isArray(selected?.inputSchema.required) ? selected.inputSchema.required as string[] : []

  useEffect(() => {
    let current = true
    setActions([]); setActionId(''); setPreview(null); setError(null)
    if (!accountId) return
    setBusy(true)
    void aiden.loadAppActions(accountId).then(result => { if (current) setActions(result) })
      .catch(cause => { if (current) setError(cause instanceof Error ? cause.message : 'Actions are unavailable') })
      .finally(() => { if (current) setBusy(false) })
    return () => { current = false }
  }, [accountId])

  const review = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!selected) return
    const data = new FormData(event.currentTarget)
    setBusy(true); setPreview(null); setError(null); setSaved(null)
    try {
      const input: Record<string, unknown> = {}
      for (const [key, schema] of Object.entries(properties)) {
        const raw = String(data.get(`field:${key}`) ?? '')
        if (!raw && !required.includes(key)) continue
        input[key] = schema.type === 'boolean' ? raw === 'true'
          : ['integer', 'number'].includes(schema.type ?? '') ? Number(raw)
          : ['array', 'object'].includes(schema.type ?? '') ? JSON.parse(raw) : raw
      }
      setPreview(await aiden.previewAppAction({ accountId, actionId, schemaVersion: selected.schemaVersion,
        providerActionVersion: selected.providerActionVersion, input }))
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Preview failed') }
    finally { setBusy(false) }
  }
  const save = async () => {
    if (!preview || !formRef.current) return
    const data = new FormData(formRef.current)
    setBusy(true); setError(null)
    try {
      creationRequest.current ??= crypto.randomUUID()
      const result = await aiden.createAppWorkflow({ name: String(data.get('workflowName') ?? ''), preview, requestId: creationRequest.current,
        expression: String(data.get('workflowSchedule') ?? ''), timezone: String(data.get('workflowTimezone') ?? 'UTC') })
      setSaved(result.name); setPreview(null)
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Workflow could not be saved') }
    finally { setBusy(false) }
  }
  return <article className="surface-card" style={{ padding: 18, marginTop: 24 }} aria-labelledby="workflow-title">
    <span className="eyebrow">Workflow Ops</span><h3 id="workflow-title">One account. One reviewed action.</h3>
    <p>Create a reusable app action. Run it and inspect Evidence in Automations. Saving does not run it; external changes require a fresh exact-action approval.</p>
    <form ref={formRef} onSubmit={event => { void review(event) }} onChange={() => { setPreview(null); setSaved(null); creationRequest.current = null }} style={{ display: 'grid', gap: 12 }}>
      <fieldset disabled={busy} style={{ display: 'grid', gap: 12, border: 0, padding: 0, minWidth: 0 }}>
        <label>Connected account<select value={accountId} onChange={event => setAccountId(event.target.value)} required>
          <option value="">Choose account</option>{accounts.filter(account => account.status === 'active' && account.health === 'healthy').map(account => <option key={account.accountId} value={account.accountId}>{account.label} · {account.toolkitId}</option>)}
        </select></label>
        <label>Action<select value={actionId} onChange={event => setActionId(event.target.value)} required>
          <option value="">Choose action</option>{actions.map(action => <option key={action.actionId} value={action.actionId}>{action.label} · {action.operation === 'read' ? 'Read only' : 'Approval required'}</option>)}
        </select></label>
        {selected && <div key={`${accountId}:${actionId}`} style={{ display: 'grid', gap: 10 }}>
          <p>{selected.description}</p>
          {Object.entries(properties).map(([key, schema]) => <label key={key}>{key}{required.includes(key) ? ' *' : ''}
            {schema.type === 'boolean' ? <select name={`field:${key}`}><option value="false">No</option><option value="true">Yes</option></select>
              : schema.enum ? <select name={`field:${key}`} required={required.includes(key)}><option value="">Choose</option>{schema.enum.map(value => <option key={String(value)} value={String(value)}>{String(value)}</option>)}</select>
              : <textarea name={`field:${key}`} rows={2} maxLength={16000} required={required.includes(key)} placeholder={['object', 'array'].includes(schema.type ?? '') ? 'JSON value' : schema.description ?? key} />}
          </label>)}
        </div>}
        <label>Workflow name<input name="workflowName" required maxLength={200} placeholder="Repository issue brief" /></label>
        <label>When to run<select name="workflowSchedule" defaultValue=""><option value="">Manual only</option><option value="0 9 * * 1-5">Weekdays at 9:00</option><option value="0 9 * * *">Every day at 9:00</option></select></label>
        <label>Schedule timezone<input name="workflowTimezone" defaultValue={Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'} required /></label>
        <p>Missed runs are skipped. Overlapping runs are skipped. Unknown external outcomes require reconciliation, not a blind retry.</p>
        <button className="nav-btn" type="submit" disabled={!selected}>Preview exact action</button>
      </fieldset>
    </form>
    {error && <p role="alert">{error}</p>}
    {preview && <section aria-label="Exact workflow preview" style={{ marginTop: 16 }}>
      <p>{preview.account.label} · {preview.step.actionId} · schema {preview.step.schemaVersion} · version {preview.step.providerActionVersion}</p>
      <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{JSON.stringify(preview.step.input, null, 2)}</pre>
      <p>{preview.approvalRequired ? 'Each mutation pauses for approval before execution.' : 'Read-only action; external content remains untrusted.'}</p>
      <details><summary>Preview identity</summary><code style={{ overflowWrap: 'anywhere' }}>{preview.digest}</code></details>
      <button className="nav-btn" type="button" disabled={busy} onClick={() => { void save() }}>Save workflow</button>
    </section>}
    {saved && <p role="status">Saved {saved}. No action has run.</p>}
    <button type="button" className="nav-btn" onClick={() => openWorkbenchDestination({ view: 'automations' })}>Open workflow runs and history</button>
  </article>
}

function ContentStudioComingSoon() {
  return <section className="workspace-surface product-workspace" aria-labelledby="content-studio-title">
    <header className="workspace-surface-header"><div>
      <p className="product-footnote">Coming Soon</p>
      <h2 id="content-studio-title">Content Studio</h2>
      <p>Plan, create and publish from one workspace. In development for Pro and Pro Plus.</p>
    </div></header>
    <ul className="studio-feature-list">
      {['Image creation', 'Video creation', 'Voice and audio', 'Scripts and written content', 'Content planning', 'Publishing workflows'].map(feature => <li key={feature}>{feature}</li>)}
    </ul>
  </section>
}

function AgentConnections() {
  const { openWorkbenchDestination } = useDevOS()
  const [health, setHealth] = useState<aiden.ExternalCodingHealth | null>(null)
  const [error, setError] = useState(false)
  const [busy, setBusy] = useState(false)
  return <div className="apps-card-grid artifact-gallery" aria-label="External agents">
    <article className="surface-card catalog-app">
      <h3>OpenAI Codex</h3>
      <p>Approved coding Jobs use the existing Codex CLI connection. Your Codex account covers its usage.</p>
      {health && <dl>
        <dt>Installation</dt><dd>{health.executable ? `Detected · ${health.version}` : 'Unavailable in this runtime'}</dd>
        <dt>Authentication</dt><dd>{health.authentication.replaceAll('_', ' ')}</dd>
        <dt>Execution</dt><dd>{health.reason}</dd>
      </dl>}
      {error && <p role="alert">Codex status could not be checked.</p>}
      <div className="onboarding-actions">
        <button type="button" className="nav-btn" disabled={busy} onClick={() => {
          setBusy(true); setError(false)
          void aiden.loadExternalCodingHealth().then(setHealth).catch(() => { setHealth(null); setError(true) }).finally(() => setBusy(false))
        }}>{busy ? 'Checking…' : 'Check Codex status'}</button>
        <button type="button" className="nav-btn" onClick={() => openWorkbenchDestination({ settings: 'coding' })}>Open coding settings</button>
      </div>
    </article>
    {[
      ['Claude Code', 'Existing delegation skill. The managed connection and independent execution checks are pending.'],
      ['Cursor Agent', 'MCP client connectivity is available through MCP Servers. Outbound Cursor Agent execution is unavailable.'],
      ['OpenCode', 'Existing delegation skill. The managed connection and independent execution checks are pending.'],
      ['Hermes Agent', 'Outbound execution is unavailable in this candidate.'],
    ].map(([name, detail]) => <article className="surface-card catalog-app" key={name}><h3>{name}</h3><p>{detail}</p></article>)}
  </div>
}

function AppsView() {
  const { openWorkbenchDestination } = useDevOS()
  const [snapshot, setSnapshot] = useState<aiden.WorkbenchAppsSnapshot | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [disconnecting, setDisconnecting] = useState<aiden.WorkbenchConnectedAccount | null>(null)
  const [setupTarget, setSetupTarget] = useState<string | null>(null)
  const [catalogQuery, setCatalogQuery] = useState('')
  const [catalogCategory, setCatalogCategory] = useState('All')
  const [appsTab, setAppsTab] = useState<'discover' | 'connected' | 'workflows' | 'agents' | 'mcp' | 'other'>('discover')
  const setupPanel = useRef<HTMLDivElement>(null)
  useEffect(() => { if (setupTarget) setupPanel.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }) }, [setupTarget])

  const reload = useCallback(async () => {
    try {
      setError(null)
      setSnapshot(await aiden.loadApps())
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Apps are unavailable')
    }
  }, [])

  useEffect(() => { void reload() }, [reload])

  const connect = async (toolkit: aiden.WorkbenchAppToolkit) => {
    setBusy(`connect:${toolkit.providerId}:${toolkit.toolkitId}`)
    setError(null)
    try {
      await aiden.connectApp({
        providerId: toolkit.providerId,
        toolkitId: toolkit.toolkitId,
      })
      window.dispatchEvent(new Event('aiden-app-connections-changed'))
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Connection could not start')
    } finally { setBusy(null) }
  }

  const accountAction = async (
    account: aiden.WorkbenchConnectedAccount,
    action: 'refresh' | 'reconnect' | 'disconnect',
  ) => {
    setBusy(`${action}:${account.accountId}`)
    setError(null)
    try {
      if (action === 'refresh') await aiden.refreshAppAccount(account.accountId)
      else if (action === 'disconnect') await aiden.disconnectAppAccount(account.accountId)
      else {
        await aiden.reconnectAppAccount(account.accountId)
        window.dispatchEvent(new Event('aiden-app-connections-changed'))
      }
      setDisconnecting(null)
      await reload()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Account action failed')
    } finally { setBusy(null) }
  }

  const configureProvider = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const form = event.currentTarget
    const data = new FormData(form)
    const providerId = String(data.get('providerId') ?? '').trim()
    const credential = String(data.get('credential') ?? '').trim()
    if (!providerId || !credential) { setError('Provider and credential are required'); return }
    setBusy(`configure:${providerId}`); setError(null)
    try {
      await aiden.configureAppsProvider({ providerId, credential })
      await reload()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Apps provider setup failed')
    } finally { form.reset(); setBusy(null) }
  }

  const healthLabel = (health: string) => ({
    healthy: 'Healthy', degraded: 'Needs attention', expired: 'Reconnect required',
    insufficient_scope: 'Insufficient access',
    revoked: 'Disconnected', unknown: 'Not checked', not_configured: 'Not configured',
    unavailable: 'Unavailable',
  }[health] ?? health.replace(/_/g, ' '))
  const recommendedApps = useMemo(
    () => snapshot ? catalogApps(snapshot.toolkits.filter(toolkit => ['github', 'gmail'].includes(toolkit.toolkitId)), snapshot.accounts) : [],
    [snapshot],
  )
  const catalogCategories = ['All', ...Array.from(new Set(recommendedApps.map(card => card.category)))]
  const filteredApps = recommendedApps.filter(card => (catalogCategory === 'All' || card.category === catalogCategory)
    && `${card.label} ${card.description} ${card.category}`.toLowerCase().includes(catalogQuery.trim().toLowerCase()))

  return (
    <section className="workspace-surface product-workspace" aria-labelledby="apps-title">
      <header className="workspace-surface-header">
        <div>
          <h2 id="apps-title">Connections</h2>
          <p>Find an app, connect an account, and review the access you’ve granted.</p>
        </div>
        <button type="button" className="nav-btn" onClick={() => { void reload() }} disabled={busy !== null}>Refresh</button>
      </header>

      {error && <div className="workspace-empty-state" role="alert"><strong>Apps need attention</strong><span>{error}</span></div>}

      <AppConnectionRequests onChanged={reload} />

      {!snapshot && !error ? <div className="workspace-empty-state"><strong>Loading Apps</strong><span>Checking local connected-account authority.</span></div> : null}

      {snapshot && (
        <>
          <nav className="product-tabs" aria-label="Connection sections">
            <button type="button" aria-pressed={appsTab === 'discover'} onClick={() => setAppsTab('discover')}>Apps</button>
            <button type="button" aria-pressed={appsTab === 'connected'} onClick={() => setAppsTab('connected')}>Connected accounts <span>{snapshot.accounts.filter(account => account.status !== 'revoked').length}</span></button>
            <button type="button" aria-pressed={appsTab === 'workflows'} onClick={() => setAppsTab('workflows')}>App workflows</button>
            <button type="button" aria-pressed={appsTab === 'agents'} onClick={() => setAppsTab('agents')}>Agents</button>
            <button type="button" aria-pressed={appsTab === 'mcp'} onClick={() => setAppsTab('mcp')}>MCP Servers</button>
            <button type="button" aria-pressed={appsTab === 'other'} onClick={() => setAppsTab('other')}>Other connections</button>
          </nav>
          {appsTab === 'other' && <ConnectionsWorkspace onNavigate={openWorkbenchDestination} excludeApps />}
          {appsTab === 'agents' && <AgentConnections />}
          {appsTab === 'mcp' && <MCPView />}
          {appsTab === 'connected' && <>
          <div className="artifact-gallery apps-card-grid" aria-label="Connected accounts">
            {snapshot.accounts.length === 0 ? (
              <div className="workspace-empty-state">
                <strong>No connected accounts</strong>
                <span>Choose an app to securely connect your first account.</span><button type="button" className="product-primary" onClick={() => setAppsTab('discover')}>Browse apps</button>
              </div>
            ) : snapshot.accounts.map((account) => (
              <article className="surface-card" key={account.accountId} style={{ padding: 18 }}>
                <span className="eyebrow">{account.toolkitId}</span>
                <h3 style={{ margin: '6px 0' }}>{account.label}</h3>
                <p style={{ color: account.health === 'healthy' ? 'var(--green)' : account.health === 'revoked' ? 'var(--red)' : 'var(--orange)' }}>
                  {healthLabel(account.health)}
                </p>
                <p>Permissions: {account.scopes.length ? account.scopes.join(', ') : 'Not reported by provider — review the provider authorization screen.'}</p>
                <p>Last checked: {account.lastCheckedAt ? new Date(account.lastCheckedAt).toLocaleString() : 'Not checked'}</p>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  {account.status !== 'revoked' && <button type="button" className="nav-btn" disabled={busy !== null} onClick={() => { void accountAction(account, 'refresh') }}>Check health</button>}
                  {(account.status === 'revoked' || ['expired', 'degraded', 'insufficient_scope'].includes(account.health)) && <button type="button" className="nav-btn" disabled={busy !== null} onClick={() => { void accountAction(account, 'reconnect') }}>Reconnect</button>}
                  {account.status !== 'revoked' && <button type="button" className="nav-btn" disabled={busy !== null} onClick={() => setDisconnecting(account)}>Disconnect</button>}
                </div>
              </article>
            ))}
          </div>
          </>}
          {appsTab === 'workflows' && (snapshot.accounts.some(account => account.status === 'active' && account.health === 'healthy')
            ? <AppWorkflowForm accounts={snapshot.accounts} />
            : <div className="product-empty"><ProductIcon name="automation" size={30} /><h3>Connect an account to build a workflow</h3><p>Aiden needs a healthy, explicitly selected account before it can show you its available actions.</p><button type="button" className="product-primary" onClick={() => setAppsTab('discover')}>Find an app</button></div>)}
          {appsTab === 'discover' && <>
          <div className="product-toolbar"><label className="product-search"><ProductIcon name="search" size={18} /><input type="search" aria-label="Search apps" value={catalogQuery} onChange={event => setCatalogQuery(event.target.value)} placeholder="Search apps and what you can do…" /></label><button type="button" className="nav-btn" onClick={() => setSetupTarget('More apps')}>Connection setup</button></div>
          <div className="product-filter-chips" aria-label="App categories">{catalogCategories.map(category => <button type="button" key={category} aria-pressed={catalogCategory === category} onClick={() => setCatalogCategory(category)}>{category}</button>)}</div>
          <header className="product-section-heading">
            <div><h3>Connect an app</h3><p className="product-footnote">GitHub and Gmail use your Composio project. Composio processes authorization and app data when you use these connections.</p></div>
          </header>
          <div className="artifact-gallery apps-card-grid" aria-label="Available apps">
            {filteredApps.map((card) => {
              const toolkit = card.toolkit
              return (
                <article className="surface-card catalog-app" data-app={card.label.toLowerCase()} key={card.id}>
                  <div className="catalog-app-top"><span className="catalog-app-mark" aria-hidden="true"><AppBrandIcon app={card.label} size={25} /></span><span className={`product-status ${card.status}`}>{card.status === 'setup' ? 'Setup needed' : card.status === 'attention' ? 'Needs attention' : card.status === 'connected' ? 'Connected' : 'Ready to authorize'}</span></div>
                  <h3 style={{ margin: '6px 0' }}>{card.label}</h3>
                  <span className="catalog-category">{card.category}</span>
                  <p style={{ color: 'var(--muted3)', minHeight: 36 }}>{card.description}</p>
                  {card.accounts.map((account) => (
                    <div key={account.accountId} className="app-account-row">
                      <span><strong>{account.label}</strong><small>{healthLabel(account.health)}</small></span>
                      {(account.status === 'revoked' || ['expired', 'degraded', 'insufficient_scope'].includes(account.health)) && (
                        <button type="button" className="nav-btn" disabled={busy !== null} onClick={() => { void accountAction(account, 'reconnect') }}>Reconnect</button>
                      )}
                    </div>
                  ))}
                  <button
                    type="button"
                    className="nav-btn"
                    disabled={busy !== null}
                    onClick={() => toolkit ? void connect(toolkit) : setSetupTarget(card.label)}
                  >{card.accounts.length > 0 ? 'Add another account' : toolkit ? `Connect ${card.label}` : `Set up ${card.label}`}</button>
                  {toolkit && <small className="catalog-provider">Via {snapshot.providers.find(provider => provider.id === toolkit.providerId)?.label ?? toolkit.providerId}</small>}
                </article>
              )
            })}
          </div>
          {filteredApps.length === 0 && <div className="product-empty"><ProductIcon name="search" size={28} /><h3>No matching apps</h3><p>Try another search or category. Only provider-discovered apps are listed as available.</p><button className="nav-btn" type="button" onClick={() => { setCatalogQuery(''); setCatalogCategory('All') }}>Clear filters</button></div>}
          <details className="apps-provider-diagnostics"><summary>Apps awaiting qualification</summary><p>Google Drive, Google Calendar, Google Sheets, Slack, Notion, Microsoft Outlook, Linear and HubSpot.</p></details>
          </>}
          <div ref={setupPanel}>
          {setupTarget && (
            <article className="surface-card app-setup-state" role="status">
              <span className="eyebrow">One-time setup</span>
              <h3>{setupTarget === 'More apps' ? 'Set up integrations' : `Set up integrations to connect ${setupTarget}`}</h3>
              <p>Composio is an optional connection service. A project key configures the service; each app still needs its own account authorization. Review its permissions before connecting.</p>
              <a className="nav-btn" href="https://dashboard.composio.dev/" target="_blank" rel="noopener noreferrer">Get your Composio API key</a>
              <p>In Composio, select your project, then Settings → API Keys. Use a project key, not an organization key. <a href="https://docs.composio.dev/reference/authenticating-to-composio/project-api-key-permissions" target="_blank" rel="noopener noreferrer">Permission guide</a></p>
              <p>{snapshot.providers.length === 0
                ? 'Add an integrations service key once. After that, connect each supported app from its card.'
                : `Integrations service: ${snapshot.providers.some((provider) => provider.health === 'healthy') ? 'Configured — connect an app below' : 'Needs attention'}`}</p>
              {snapshot.configuration.workbench ? (
                <form onSubmit={(event) => { void configureProvider(event) }} style={{ display: 'grid', gap: 8, marginTop: 12 }}>
                  <input type="hidden" name="providerId" value={snapshot.providers[0]?.id ?? 'composio'} />
                  <label>Integrations service access key<input name="credential" type="password" autoComplete="off" required placeholder="Paste access key" /></label>
                  <ProductButton variant="primary" type="submit" disabled={busy !== null}>{busy?.startsWith('configure:') ? 'Checking connection…' : 'Save and continue'}</ProductButton>
                  <p style={{ color: 'var(--muted2)', margin: 0 }}>Aiden sends this key once to protected local credential storage. The browser does not retain it.</p>
                </form>
              ) : snapshot.configuration.command ? (
                <p style={{ color: 'var(--muted2)' }}>This installation cannot configure integrations in Workbench. Apps remain optional and do not block Chat.</p>
              ) : null}
              <button type="button" className="nav-btn" onClick={() => setSetupTarget(null)}>Close setup</button>
              <details className="apps-provider-diagnostics"><summary>Advanced service details</summary>
                {snapshot.providers.length === 0 ? <p>Provider: Composio · not configured</p> : snapshot.providers.map((provider) => <p key={provider.id}>{provider.label} · {healthLabel(provider.health)}{provider.detail ? ` · ${provider.detail}` : ''}</p>)}
              </details>
            </article>
          )}
          </div>

          <details className="apps-provider-diagnostics">
            <summary>Advanced service diagnostics</summary>
            {snapshot.providers.length === 0
              ? <p>Apps provider is not configured.</p>
              : snapshot.providers.map((provider) => <p key={provider.id}>{provider.label} · {healthLabel(provider.health)}{provider.detail ? ` · ${provider.detail}` : ''}</p>)}
          </details>
        </>
      )}

      {disconnecting && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="disconnect-app-title">
          <div className="surface-card" style={{ maxWidth: 460, padding: 22 }}>
            <h3 id="disconnect-app-title">Disconnect {disconnecting.label}?</h3>
            <p style={{ color: 'var(--muted2)' }}>Future actions will be blocked. Durable Evidence and history remain.</p>
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
              <button type="button" className="nav-btn" onClick={() => setDisconnecting(null)} disabled={busy !== null}>Keep connected</button>
              <button type="button" className="nav-btn" onClick={() => { void accountAction(disconnecting, 'disconnect') }} disabled={busy !== null}>Disconnect</button>
            </div>
          </div>
        </div>
      )}
    </section>
  )
}

function describeAutomationSchedule(expression: string): string {
  if (expression === '0 9 * * 1-5') return 'Every weekday at 9:00 AM'
  if (expression === '0 9 * * *') return 'Every day at 9:00 AM'
  if (expression === '0 * * * *') return 'Every hour'
  return `Advanced schedule · ${expression}`
}

function AutomationsView() {
  const { selectActiveJob, openWorkbenchDestination } = useDevOS()
  const [snapshot, setSnapshot] = useState<aiden.WorkbenchAutomationSnapshot | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [preview, setPreview] = useState<string[]>([])
  const [editing, setEditing] = useState<aiden.WorkbenchAutomationSummary | null>(null)
  const [confirmingRemoval, setConfirmingRemoval] = useState<string | null>(null)
  const [workflowTab, setWorkflowTab] = useState<'workflows' | 'create' | 'history' | 'canvas'>('workflows')
  const [canvasWorkflow, setCanvasWorkflow] = useState<aiden.WorkbenchAutomationSummary | undefined>()
  const [outline, setOutline] = useState({ prompt: '', schedule: 'Every weekday at 9:00 AM', allowWrite: false })
  const automationFormRef = useRef<HTMLFormElement>(null)
  const runRequests = useRef(new Map<string, string>())
  const customerLocale = useMemo(() => detectWorkbenchLocale(), [])
  const syncOutline = () => {
    if (!automationFormRef.current) return
    const data = new FormData(automationFormRef.current)
    const expression = String(data.get('expression') ?? '').trim() || String(data.get('schedulePreset') ?? '')
    setOutline({ prompt: String(data.get('prompt') ?? ''), schedule: describeAutomationSchedule(expression), allowWrite: data.get('allowWrite') === 'on' })
    setPreview([])
  }

  const reload = useCallback(async () => {
    try { setError(null); setSnapshot(await aiden.loadAutomations()) }
    catch (cause) { setError(cause instanceof Error ? cause.message : 'Automations are unavailable') }
  }, [])
  useEffect(() => { void reload() }, [reload])

  useEffect(() => {
    if (workflowTab !== 'history') return
    let stopped = false
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      if (!document.hidden) await reload()
      if (!stopped) timer = setTimeout(poll, 3000)
    }
    timer = setTimeout(poll, 3000)
    return () => { stopped = true; clearTimeout(timer) }
  }, [workflowTab, reload])

  const create = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const form = event.currentTarget
    const data = new FormData(form)
    const input = {
      name: editing?.name ?? String(data.get('name') ?? '').trim(),
      prompt: String(data.get('prompt') ?? '').trim(),
      expression: String(data.get('expression') ?? '').trim() || String(data.get('schedulePreset') ?? '').trim(),
      timezone: String(data.get('timezone') ?? '').trim(),
      overlap: String(data.get('overlap') ?? 'queue') as 'queue' | 'skip' | 'cancel_previous',
      misfire: String(data.get('misfire') ?? 'run_once') as 'run_once' | 'skip' | 'catch_up',
      allowWrite: data.get('allowWrite') === 'on',
    }
    if (!input.name || !input.prompt || !input.expression || !input.timezone) { setError('Every automation field is required'); return }
    setBusy(editing ? 'edit' : 'create'); setError(null)
    try {
      if (editing) await aiden.reviseAutomation(editing.automationId, input)
      else await aiden.createAutomation(input)
      form.reset(); setPreview([]); setEditing(null); syncOutline(); setWorkflowTab('workflows'); await reload()
    }
    catch (cause) { setError(cause instanceof Error ? cause.message : `Automation could not be ${editing ? 'updated' : 'created'}`) }
    finally { setBusy(null) }
  }

  const previewSchedule = async (form: HTMLFormElement) => {
    const data = new FormData(form)
    const expression = String(data.get('expression') ?? '').trim() || String(data.get('schedulePreset') ?? '').trim()
    const timezone = String(data.get('timezone') ?? '').trim()
    if (!expression || !timezone) { setError('Schedule and timezone are required for preview'); return }
    setBusy('preview'); setError(null)
    try { setPreview((await aiden.previewAutomationSchedule({ expression, timezone })).instants) }
    catch (cause) { setError(cause instanceof Error ? cause.message : 'Schedule preview failed') }
    finally { setBusy(null) }
  }

  const action = async (automation: aiden.WorkbenchAutomationSummary, kind: 'run' | 'toggle' | 'replay' | 'remove') => {
    setBusy(`${kind}:${automation.automationId}`); setError(null)
    try {
      if (kind === 'run') {
        const request = runRequests.current.get(automation.automationId) ?? crypto.randomUUID()
        runRequests.current.set(automation.automationId, request)
        await aiden.runAutomationNow(automation.automationId, request)
        runRequests.current.delete(automation.automationId)
        setWorkflowTab('history')
      }
      else if (kind === 'replay' && automation.lastOccurrence) await aiden.replayAutomationOccurrence(automation.lastOccurrence.occurrenceId)
      else if (kind === 'remove') await aiden.removeAutomation(automation.automationId)
      else await aiden.setAutomationEnabled(automation.automationId, !automation.enabled)
      if (kind === 'remove') setConfirmingRemoval(null)
      await reload()
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Automation action failed') }
    finally { setBusy(null) }
  }

  const applyAutomationTemplate = (template: typeof AUTOMATION_TEMPLATES[number]) => {
    const form = automationFormRef.current
    if (!form) return
    form.reset()
    setEditing(null)
    const name = form.elements.namedItem('name') as HTMLInputElement | null
    const prompt = form.elements.namedItem('prompt') as HTMLTextAreaElement | null
    const preset = form.elements.namedItem('schedulePreset') as HTMLSelectElement | null
    const expression = form.elements.namedItem('expression') as HTMLInputElement | null
    if (name) name.value = template.label
    if (prompt) prompt.value = template.prompt
    if (preset && Array.from(preset.options).some((option) => option.value === template.expression)) preset.value = template.expression
    else if (expression) expression.value = template.expression
    setPreview([])
    syncOutline()
    setWorkflowTab('create')
  }

  const editAutomation = (automation: aiden.WorkbenchAutomationSummary) => {
    const form = automationFormRef.current
    if (!form || automation.action.kind !== 'prompt' || automation.trigger.kind !== 'schedule') return
    setEditing(automation)
    const name = form.elements.namedItem('name') as HTMLInputElement | null
    const prompt = form.elements.namedItem('prompt') as HTMLTextAreaElement | null
    const expression = form.elements.namedItem('expression') as HTMLInputElement | null
    const timezone = form.elements.namedItem('timezone') as HTMLInputElement | null
    const overlap = form.elements.namedItem('overlap') as HTMLSelectElement | null
    const misfire = form.elements.namedItem('misfire') as HTMLSelectElement | null
    const allowWrite = form.elements.namedItem('allowWrite') as HTMLInputElement | null
    if (name) name.value = automation.name
    if (prompt) prompt.value = automation.action.prompt ?? ''
    if (expression) expression.value = automation.trigger.expression ?? ''
    if (timezone) timezone.value = automation.trigger.timezone ?? customerLocale.timeZone
    if (overlap) overlap.value = automation.policies.overlap
    if (misfire) misfire.value = automation.policies.misfire.kind === 'catch_up' ? 'catch_up' : automation.policies.misfire.kind
    if (allowWrite) allowWrite.checked = automation.capabilities.includes('repository.write')
    setPreview([])
    syncOutline()
    setWorkflowTab('create')
    form.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  return (
    <section className="workspace-surface automation-surface product-workspace" aria-labelledby="automations-title">
      <header className="workspace-surface-header">
        <div><span className="eyebrow">Make good work repeatable</span><h2 id="automations-title">Automations</h2><p>Set a routine once. Review the results, not a wall of execution logs.</p></div>
        <button type="button" className="nav-btn" onClick={() => { void reload() }} disabled={busy !== null}>Refresh</button>
      </header>
      {error && <div className="workspace-empty-state" role="alert"><strong>Automations need attention</strong><span>{error}</span></div>}
      {snapshot && !snapshot.capability.available && <div className="workspace-empty-state"><strong>Pro capability required</strong><span>{snapshot.capability.reason}</span></div>}
      {snapshot?.capability.available && (
        <>
          <nav className="product-tabs" aria-label="Automation sections"><button type="button" aria-pressed={workflowTab === 'workflows'} onClick={() => setWorkflowTab('workflows')}>My workflows <span>{snapshot.automations.length}</span></button><button type="button" aria-pressed={workflowTab === 'canvas'} disabled={!snapshot.capability.visualWorkflows} title={snapshot.capability.visualWorkflows ? 'Build a connected workflow' : 'Restart Aiden to load visual workflow support'} onClick={() => { setCanvasWorkflow(undefined); setWorkflowTab('canvas') }}>Visual builder</button><button type="button" aria-pressed={workflowTab === 'create'} onClick={() => setWorkflowTab('create')}>{editing ? 'Edit workflow' : 'Create workflow'}</button><button type="button" aria-pressed={workflowTab === 'history'} onClick={() => setWorkflowTab('history')}>Run history</button></nav>
          {workflowTab === 'canvas' && snapshot.capability.visualWorkflows && <WorkflowCanvas key={canvasWorkflow?.revisionId ?? 'new'} existing={canvasWorkflow} onClose={() => setWorkflowTab('workflows')} onSaved={() => { setWorkflowTab('workflows'); void reload() }} />}
          {workflowTab === 'workflows' && <section className="product-template-section"><div className="product-section-heading"><div><h3>Start with an outcome</h3><p className="product-footnote">Choose a starting point. Review and customise it before anything runs.</p></div><button className="nav-btn" type="button" onClick={() => setWorkflowTab('create')}>Build your own</button></div><div className="workflow-template-grid">{AUTOMATION_TEMPLATES.map(template => <button type="button" key={template.id} onClick={() => applyAutomationTemplate(template)}><ProductIcon name="automation" size={22} /><strong>{template.label}</strong><span>{template.prompt}</span><small>Customise workflow →</small></button>)}</div></section>}
          <div hidden={workflowTab !== 'create'}>
          <div className="workflow-builder-layout">
          <form ref={automationFormRef} className="surface-card automation-create" onChange={syncOutline} onSubmit={(event) => { void create(event) }}>
            <div><span className="eyebrow">{editing ? 'Edit automation' : 'Create automation'}</span><h3>{editing ? editing.name : 'Schedule reliable work'}</h3><p className="automation-meta">{editing ? 'Saving creates a new durable revision. Prior runs keep their exact original revision.' : 'Choose a template or describe the task yourself. Nothing runs until you create it.'}</p></div>
            {!editing && <div className="automation-templates" aria-label="Automation templates">
              {AUTOMATION_TEMPLATES.map((template) => <button key={template.id} type="button" onClick={() => applyAutomationTemplate(template)}>{template.label}</button>)}
            </div>}
            <label><span className="automation-step">1</span><strong>What should Aiden do?</strong><input name="name" required readOnly={editing !== null} placeholder="Automation name" /><textarea name="prompt" required placeholder="Describe the result Aiden should produce" rows={3} /></label>
            <div className="automation-schedule-fields">
              <label><span><span className="automation-step">2</span><strong>When?</strong></span><select name="schedulePreset" defaultValue="0 9 * * 1-5"><option value="0 9 * * 1-5">Every weekday at 9:00 AM</option><option value="0 9 * * *">Every day at 9:00 AM</option><option value="0 * * * *">Every hour</option></select></label>
              <label><span>Timezone</span><input name="timezone" required defaultValue={customerLocale.timeZone} aria-label="IANA timezone" /></label>
            </div>
            <details className="automation-advanced"><summary>Advanced schedule</summary><input name="expression" placeholder="Cron expression, for example 0 9 * * 1-5" aria-label="Advanced cron schedule" /></details>
            <div><span className="automation-step">3</span><strong>When runs overlap or Aiden was offline</strong></div><div className="automation-safety-fields">
              <label><span>If a previous run is working</span><select name="overlap" defaultValue="queue"><option value="queue">Wait for it to finish</option><option value="skip">Skip the new run</option><option value="cancel_previous">Stop it, then start the new run</option></select></label>
              <label><span>If Aiden was offline</span><select name="misfire" defaultValue="run_once"><option value="run_once">Run once when Aiden returns</option><option value="skip">Skip missed runs</option><option value="catch_up">Catch up at most 3 runs</option></select></label>
            </div>
            <label className="automation-write-option"><input type="checkbox" name="allowWrite" /><span>Allow workspace changes. Consequential actions still require normal Aiden approval.</span></label>
            <div><span className="automation-step">4</span><strong>Review &amp; Create</strong><p className="automation-meta">Scheduling never bypasses approvals. This automation stays bound to the current workspace.</p></div><div className="automation-actions">
              <button type="button" className="nav-btn" disabled={busy !== null} onClick={(event) => { void previewSchedule(event.currentTarget.form!) }}>Preview next 5</button>
              {editing && <ProductButton type="button" variant="ghost" disabled={busy !== null} onClick={() => { automationFormRef.current?.reset(); setEditing(null); syncOutline(); setWorkflowTab('workflows') }}>Cancel edit</ProductButton>}
              <ProductButton type="submit" variant="primary" disabled={busy !== null}>{busy === 'edit' ? 'Saving…' : busy === 'create' ? 'Creating…' : editing ? 'Save new revision' : 'Create automation'}</ProductButton>
            </div>
            {preview.length > 0 && <ol className="automation-preview">{preview.map((instant) => <li key={instant}>{new Date(instant).toLocaleString(customerLocale.locale)} <code>{instant}</code></li>)}</ol>}
          </form>
          <WorkflowOutline {...outline} />
          </div></div>
          <div hidden={workflowTab !== 'workflows'}>
          <div className="artifact-gallery automation-grid" aria-label="Automations">
            {snapshot.automations.length === 0 ? <div className="product-empty"><ProductIcon name="clock" size={28} /><h3>Your first routine starts here</h3><p>Choose a template above or describe your own recurring task. Nothing runs until you create it.</p></div> : snapshot.automations.map((automation) => (
              <article className="surface-card automation-card" key={automation.automationId}>
                <span className="eyebrow">{automation.enabled ? 'Active' : 'Paused'}</span>
                <h3>{automation.name}</h3>
                <p>{automation.trigger.kind === 'schedule' ? `${describeAutomationSchedule(automation.trigger.expression)} · ${automation.trigger.timezone}` : automation.trigger.kind}</p>
                <p className="automation-meta">Next: {automation.nextFireAt ? new Date(automation.nextFireAt).toLocaleString(customerLocale.locale) : 'Not scheduled'}</p>
                {automation.lastOccurrence && <p className="automation-meta">Last run: {automation.lastOccurrence.state.replaceAll('_', ' ')}</p>}
                <details className="automation-advanced"><summary>Advanced details</summary><p className="automation-meta">Revision {automation.revisionNumber} · Automation ID {automation.automationId}</p></details>
                <div className="automation-actions">
                  {automation.visual && <button type="button" className="nav-btn" disabled={busy !== null} onClick={() => { setCanvasWorkflow(automation); setWorkflowTab('canvas') }}>Open canvas</button>}
                  <button type="button" className="nav-btn" disabled={busy !== null} onClick={() => { void action(automation, 'run') }}>Run now</button>
                  {!automation.visual && automation.action.kind === 'prompt' && automation.trigger.kind === 'schedule' && <button type="button" className="nav-btn" disabled={busy !== null} onClick={() => editAutomation(automation)}>Edit</button>}
                  <button type="button" className="nav-btn" disabled={busy !== null} onClick={() => { void action(automation, 'toggle') }}>{automation.enabled ? 'Pause' : 'Resume'}</button>
                  {automation.lastOccurrence && automation.lastOccurrence.state !== 'unknown' && <button type="button" className="nav-btn" disabled={busy !== null} onClick={() => { void action(automation, 'replay') }}>Replay</button>}
                  {!automation.enabled && confirmingRemoval !== automation.automationId && <button type="button" className="nav-btn" disabled={busy !== null} onClick={() => setConfirmingRemoval(automation.automationId)}>Remove</button>}
                  {!automation.enabled && confirmingRemoval === automation.automationId && <>
                    <span className="automation-meta">Its durable history will remain available.</span>
                    <button type="button" className="nav-btn" disabled={busy !== null} onClick={() => { void action(automation, 'remove') }}>Confirm removal</button>
                    <button type="button" className="nav-btn" disabled={busy !== null} onClick={() => setConfirmingRemoval(null)}>Cancel</button>
                  </>}
                </div>
              </article>
            ))}
          </div>
          </div>
          <div hidden={workflowTab !== 'history'}>
          <section className="surface-card automation-history" aria-labelledby="automation-history-title">
            <div><span className="eyebrow">Durable history</span><h3 id="automation-history-title">Run history</h3><p className="product-footnote">Actual outcomes, verification, and evidence from each run. Removed workflows keep their history.</p></div>
            {snapshot.history.length === 0 ? <p className="automation-meta">No occurrences yet.</p> : (
              <div className="automation-history-list">
                {snapshot.history.map((occurrence) => (
                  <article key={occurrence.occurrenceId} className="automation-history-row">
                    <strong>{occurrence.state.replaceAll('_', ' ')}</strong>
                    <span>{new Date(occurrence.triggeredAt).toLocaleString(customerLocale.locale)}</span>
                    <span>{presentAutomationOccurrence({ state: occurrence.state, delivery: occurrence.detail.delivery ?? null }).label}</span>
                    {occurrence.detail.reason && <span>{occurrence.detail.reason}</span>}
                    {occurrence.execution && (
                      <div className="automation-child-execution">
                        <strong>{snapshot.automations.find(item => item.automationId === occurrence.automationId)?.name ?? 'Workflow run'}</strong>
                        <span>
                          {presentRuntimeStatus(occurrence.execution.status).label}
                          {' · '}{occurrence.execution.verification === 'verified' ? 'Verified' : occurrence.execution.verification.replaceAll('_', ' ')}
                          {' · '}{occurrence.execution.evidenceCount} Evidence
                          {' · '}{occurrence.execution.cleanupState.replaceAll('_', ' ')}
                        </span>
                        <small>{occurrence.execution.required ? 'Required child execution' : 'Execution'}{occurrence.execution.parentJobId ? ' · linked to parent work' : ''}</small>
                        {occurrence.jobId && occurrence.attemptId && occurrence.execution.runId !== null && (
                          <button type="button" className="nav-btn" onClick={() => {
                            selectActiveJob({
                              sessionId: occurrence.execution!.sessionId,
                              jobId: occurrence.jobId!,
                              attemptId: occurrence.attemptId,
                              runId: occurrence.execution!.runId,
                              status: occurrence.execution!.endedAt === null
                                ? normalizeActiveJobStatus(occurrence.execution!.status)
                                : 'terminal',
                              updatedAt: occurrence.execution!.endedAt ?? occurrence.execution!.startedAt ?? occurrence.updatedAt,
                              title: occurrence.execution!.title,
                              statusDetail: occurrence.execution!.verification,
                            })
                            openWorkbenchDestination({ view: 'activity' })
                          }}>Open child evidence</button>
                        )}
                      </div>
                    )}
                    <details className="automation-advanced"><summary>Advanced details</summary><div><code>Occurrence ID {occurrence.occurrenceId}</code>{occurrence.jobId && <code>Job {occurrence.jobId}</code>}{occurrence.replayOfOccurrenceId && <code>Replay of {occurrence.replayOfOccurrenceId}</code>}<code>Trigger {occurrence.triggerKind}</code></div></details>
                  </article>
                ))}
              </div>
            )}
          </section>
          </div>
        </>
      )}
    </section>
  )
}

function SponsorsView() {
  return (
    <section className="workspace-surface sponsor-surface" aria-labelledby="sponsors-title">
      <header className="workspace-surface-header">
        <div>
          <span className="eyebrow">Independent and local-first</span>
          <h2 id="sponsors-title">Sponsors</h2>
          <p>Aiden is built independently. Support helps fund development, testing and infrastructure.</p>
        </div>
        <a className="sponsor-button" href={SPONSOR_URL} target="_blank" rel="noopener noreferrer">Sponsor Aiden</a>
      </header>
      <div className="sponsor-list" aria-label="Top Sponsors">
        <h3>Top Sponsors</h3>
        {PUBLIC_SPONSORS.length === 0 ? (
          <div className="workspace-empty-state">
            <strong>No public sponsors yet</strong>
            <span>Become the first supporter. Recognition is always opt-in.</span>
            <a href={SPONSOR_URL} target="_blank" rel="noopener noreferrer">Sponsor Aiden</a>
          </div>
        ) : PUBLIC_SPONSORS.map((sponsor) => (
          <article className="sponsor-card" key={sponsor.displayName}>
            <span className="sponsor-avatar" aria-hidden="true">{sponsor.displayName.slice(0, 1).toUpperCase()}</span>
            <div>
              {sponsor.profileUrl
                ? <a href={sponsor.profileUrl} target="_blank" rel="noopener noreferrer"><strong>{sponsor.displayName}</strong></a>
                : <strong>{sponsor.displayName}</strong>}
              {sponsor.tier && <small>{sponsor.tier}</small>}
              {sponsor.message && <p>{sponsor.message}</p>}
            </div>
          </article>
        ))}
      </div>
    </section>
  )
}

function LiveExecutionPane() {
  const {
    liveExecution, liveExecutionSelection, selectLiveExecutionSurface,
    toggleLiveExecutionPin, liveViewOpen, collapseLiveExecution,
  } = useDevOS()
  if (!liveExecution || !liveViewOpen || liveExecution.surfaces.length === 0) return null
  const selected = liveExecution.surfaces.find(
    (surface) => surface.surfaceId === liveExecutionSelection.selectedSurfaceId,
  ) ?? liveExecution.activeSurface ?? liveExecution.surfaces[0]
  const isPinned = liveExecutionSelection.pinnedSurfaceId === selected.surfaceId
  const statusLabel = selected.status.replace(/_/g, ' ')
  const terminalText = selected.terminal?.chunks.map((chunk) => chunk.data).join('') ?? ''
  return (
    <aside className="live-execution-pane" aria-label="Live Execution">
      <header className="live-execution-header">
        <div>
          <strong>Live Execution</strong>
          <span>{selected.title} · {statusLabel}</span>
        </div>
        <div className="live-execution-actions">
          <button type="button" aria-pressed={isPinned} onClick={toggleLiveExecutionPin}>{isPinned ? 'Following is off' : 'Keep this open'}</button>
          <button type="button" onClick={collapseLiveExecution}>Collapse</button>
        </div>
      </header>
      {liveExecutionSelection.attentionSurfaceId && liveExecutionSelection.attentionSurfaceId !== selected.surfaceId && (
        <button type="button" className="live-execution-attention" onClick={() => selectLiveExecutionSurface(liveExecutionSelection.attentionSurfaceId!)}>
          Another execution view needs attention
        </button>
      )}
      {liveExecution.surfaces.length > 1 && (
        <nav className="live-execution-tray" aria-label="Execution views">
          {liveExecution.surfaces.slice(0, 4).map((surface) => (
            <button
              key={surface.surfaceId}
              type="button"
              className={surface.surfaceId === selected.surfaceId ? 'is-active' : ''}
              onClick={() => selectLiveExecutionSurface(surface.surfaceId)}
            >{surface.title}<small>{surface.status}</small></button>
          ))}
        </nav>
      )}
      <div className="live-execution-body">
        {selected.kind === 'terminal' && selected.terminal && (
          <div className="live-terminal-surface">
            <LiveExecutionTerminal surface={selected} />
            {selected.terminal.truncated && <small>Recent output shown · older output remains outside the browser projection.</small>}
            {selected.status === 'disconnected' && <p className="live-execution-notice">Terminal stream disconnected. The Job may still be running.</p>}
            <span className="sr-only">{terminalText}</span>
          </div>
        )}
        {selected.kind === 'browser' && selected.browser && (
          <section className="live-browser-surface">
            {selected.browser.tabs.length > 0 && (
              <div className="live-browser-tabs" aria-label="Browser tabs">
                {selected.browser.tabs.map((tab) => (
                  <span key={tab.tabId} className={tab.active ? 'is-active' : ''} title={`${tab.title || tab.name} — ${tab.url}`}>
                    {tab.name}
                  </span>
                ))}
              </div>
            )}
            <div className="live-browser-address"><span>{selected.browser.navigationStatus}</span><strong>{selected.browser.title || 'Untitled page'}</strong></div>
            <p>{selected.browser.url || 'No current URL'}</p>
            {selected.browser.frame ? (
              <div className="live-browser-frame-placeholder has-frame">
                <img src={`/api/artifacts/${encodeURIComponent(selected.browser.frame.artifactId)}/content`} alt={`Latest browser view of ${selected.browser.title || selected.browser.url || 'current page'}`} />
                <small>{selected.browser.stale ? `May be stale · ${Math.round((selected.browser.captureAgeMs ?? 0) / 1000)}s old` : 'Current captured state'}</small>
              </div>
            ) : selected.browser.snapshotId ? (
              <div className="live-browser-frame-placeholder">
                <strong>Latest structured browser state</strong>
                <span>Snapshot {selected.browser.snapshotId}</span>
                <small>{selected.browser.stale ? `May be stale · ${Math.round((selected.browser.captureAgeMs ?? 0) / 1000)}s old` : 'Current observation'}</small>
              </div>
            ) : <div className="live-execution-empty">No visual frame has been captured. Structured browser state remains available.</div>}
          </section>
        )}
        {selected.kind === 'changes' && selected.changes && (
          <section className="live-execution-list"><h3>{selected.changes.count} {selected.changes.count === 1 ? 'file' : 'files'} changed</h3>{selected.changes.paths.map((item) => <div key={item}>◇ {item}</div>)}</section>
        )}
        {selected.kind === 'validation' && selected.validation && (
          <section className="live-execution-list"><h3>Validation</h3>{selected.validation.refs.map((item) => <div key={item}>{selected.validation?.verified ? '✓' : '●'} {item}</div>)}</section>
        )}
        {selected.kind === 'workspace' && selected.workspace && (
          <section className="live-execution-list"><h3>Workspace</h3><div>{selected.workspace.state}</div><div>Base {selected.workspace.baseHead}</div>{selected.workspace.baseBranch && <div>Branch {selected.workspace.baseBranch}</div>}</section>
        )}
        {selected.kind === 'artifact' && selected.artifact && (
          <section className="live-execution-list"><h3>Artifacts</h3>{selected.artifact.names.map((item, index) => <div key={selected.artifact!.ids[index]}>◇ {item}</div>)}</section>
        )}
        {selected.kind === 'app_action' && selected.appAction && (
          <section className="live-app-action"><span>{selected.appAction.provider}</span><h3>{selected.appAction.action}</h3><p>{selected.appAction.state.replace(/_/g, ' ')}</p></section>
        )}
      </div>
      <footer className="live-execution-footer">
        <span>{liveExecution.job.status}</span>
        <span>Job {liveExecution.job.jobId.slice(0, 12)} · Attempt {liveExecution.job.attemptId.slice(0, 12)}</span>
      </footer>
    </aside>
  )
}

function LiveActivitySurface() {
  const {
    liveActivity, runProjection, runArtifacts, selectedContext,
    isStreaming, thinking, refreshProjection, browserSession, controlBrowser,
  } = useDevOS()
  const [expanded, setExpanded] = useState(false)
  const [decisionPending, setDecisionPending] = useState<string | null>(null)
  const [decisionError, setDecisionError] = useState<string | null>(null)
  const [telemetryVisible, setTelemetryVisible] = useState(false)
  const [telemetryLeaving, setTelemetryLeaving] = useState(false)
  const [codingSessions, setCodingSessions] = useState<aiden.WorkbenchCodingSession[]>([])
  const [codingPending, setCodingPending] = useState<'apply' | 'discard' | 'discard-unknown' | null>(null)
  const [codingReview, setCodingReview] = useState<aiden.WorkbenchCodingReview | null>(null)
  const [codingReviewError, setCodingReviewError] = useState<string | null>(null)
  const [selectedArtifact, setSelectedArtifact] = useState<aiden.WorkbenchArtifact | null>(null)
  const summary = summarizeCompletedActivity(liveActivity)
  const approvals = runProjection?.receipt.terminal ? [] : pendingApprovalsForProjection(
    runProjection?.approvals ?? [],
    runProjection?.identity,
  )
  const running = isStreaming || summary.running > 0 || Boolean(thinking)
  const showTelemetry = shouldShowChatTelemetry({
    running,
    pendingApprovalCount: approvals.length,
    terminal: runProjection?.receipt.terminal,
  })
  const visibleActivity = selectChatLiveActivity(liveActivity)
  const semanticProgress = projectSemanticProgress(liveActivity)
  const currentActivity = visibleActivity.at(-1)
  const currentDuration = currentActivity?.durationMs == null
    ? null
    : currentActivity.durationMs < 1_000
      ? `${currentActivity.durationMs}ms`
      : `${(currentActivity.durationMs / 1_000).toFixed(1)}s`
  const currentLabel = approvals.length > 0 && !running
    ? 'Approval required'
    : runProjection?.receipt.terminal
      ? presentRuntimeStatus(runProjection.receipt.status).label
      : currentActivity
        ? `${currentActivity.label}${currentActivity.detail ? ` · ${currentActivity.detail}` : ''}`
        : (thinking?.message || 'Aiden is working')

  useEffect(() => {
    let active = true
    const jobId = selectedContext.jobId
    if (!jobId) {
      setCodingSessions([])
      setCodingReview(null)
      return () => { active = false }
    }
    void aiden.loadCodingSessions(jobId)
      .then((sessions) => { if (active) setCodingSessions(sessions) })
      .catch(() => { if (active) setCodingSessions([]) })
    return () => { active = false }
  }, [selectedContext.jobId, runProjection])

  useEffect(() => {
    if (showTelemetry) {
      setTelemetryVisible(true)
      setTelemetryLeaving(false)
      if (approvals.length > 0) setExpanded(true)
      return
    }
    setExpanded(false)
    if (!telemetryVisible) return
    const fadeTimer = window.setTimeout(() => setTelemetryLeaving(true), 1_000)
    const removeTimer = window.setTimeout(() => {
      setTelemetryVisible(false)
      setTelemetryLeaving(false)
    }, 1_180)
    return () => {
      window.clearTimeout(fadeTimer)
      window.clearTimeout(removeTimer)
    }
  }, [showTelemetry, telemetryVisible, approvals.length])
  const codingSession = codingSessions.at(-1)
  if (!telemetryVisible && runArtifacts.length === 0 && !codingSession) return null

  const decide = async (approvalId: string, decision: 'approved' | 'denied') => {
    setDecisionPending(approvalId)
    setDecisionError(null)
    try {
      await aiden.decideApproval(approvalId, decision)
      refreshProjection()
    } catch (error) {
      setDecisionError(error instanceof Error ? error.message : 'Approval is no longer actionable')
      refreshProjection()
    } finally {
      setDecisionPending(null)
    }
  }

  const decideCoding = async (decision: 'apply' | 'discard') => {
    if (!codingSession?.promotion) return
    setCodingPending(decision)
    try {
      await aiden.decideCodingPromotion(codingSession.promotion.promotionId, decision)
      if (selectedContext.jobId) setCodingSessions(await aiden.loadCodingSessions(selectedContext.jobId))
      refreshProjection()
    } finally {
      setCodingPending(null)
    }
  }


  const reviewCoding = async () => {
    if (!codingSession?.promotion) return
    setCodingReviewError(null)
    try {
      setCodingReview(await aiden.loadCodingReview(codingSession.promotion.promotionId))
    } catch (error) {
      setCodingReviewError(error instanceof Error ? error.message : String(error))
    }
  }

  const discardUnknownCoding = async () => {
    if (!codingSession) return
    setCodingPending('discard-unknown')
    setCodingReviewError(null)
    try {
      await aiden.discardUnknownCodingSession(codingSession.codingSessionId)
      if (selectedContext.jobId) setCodingSessions(await aiden.loadCodingSessions(selectedContext.jobId))
      refreshProjection()
    } catch (error) {
      setCodingReviewError(error instanceof Error ? error.message : String(error))
    } finally {
      setCodingPending(null)
    }
  }

  return (
    <section className={`live-activity-surface ${telemetryVisible ? 'has-telemetry' : 'is-artifact-only'}`} aria-label="Current activity and artifacts">
      {telemetryVisible && (
        <div className={`live-telemetry ${telemetryLeaving ? 'is-leaving' : ''}`}>
          <button type="button" className="live-activity-summary" onClick={() => setExpanded((open) => !open)}>
            <span className={running ? 'activity-pulse' : ''}>{approvals.length > 0 && !running ? '!' : '◐'}</span>
            <span className="live-activity-current">{currentLabel}</span>
            <span className="live-activity-count">{currentDuration ? `${currentDuration} · ` : ''}{expanded ? '−' : '+'}</span>
          </button>
          {expanded && (
            <div className="live-activity-details">
              {semanticProgress.slice(-3).map((phase) => (
                <div key={phase.id} className={`live-activity-row status-${phase.status}`} data-progress-id={phase.id}>
                  <span>{phase.status === 'running' ? '●' : phase.status === 'complete' ? '✓' : phase.status === 'failed' ? '×' : '!'}</span>
                  <span className="live-activity-label"><strong>{phase.label}</strong>{phase.detail && phase.detail !== phase.label ? <small> · {phase.detail}</small> : null}</span>
                </div>
              ))}
              </div>
          )}
          {approvals.map((approval) => (
            <div key={approval.approvalId} className="approval-card">
              {(() => {
                const presentation = presentApproval(approval)
                return <>
              <div><strong>{approval.externalCoding ? 'External Coding Agent' : 'Your approval is needed'}</strong><span>{presentation.risk}</span></div>
              <dl className="approval-details approval-summary">
                <dt>What</dt><dd>{presentation.what}</dd>
                <dt>Where</dt><dd>{presentation.where}</dd>
                <dt>Why</dt><dd>{presentation.why}</dd>
                <dt>Impact</dt><dd>{presentation.impact}</dd>
                <dt>Risk</dt><dd>{presentation.risk}</dd>
                <dt>After approval</dt><dd>{presentation.afterApproval}</dd>
              </dl>
              {approval.externalCoding && (
                <dl className="approval-details">
                  <dt>Repository</dt><dd>{approval.externalCoding.repository}</dd>
                  <dt>Requested scope</dt><dd>{approval.externalCoding.requestedScope.join(', ') || 'No writable paths declared'}</dd>
                  <dt>Protected</dt><dd>{approval.externalCoding.protectedPaths.join(', ') || 'No additional paths declared'}</dd>
                  <dt>Network</dt><dd>Disabled</dd>
                  <dt>Package installation</dt><dd>Not allowed</dd>
                  <dt>Git write operations</dt><dd>Commit / Push / Tag / Merge disabled</dd>
                  <dt>Changes</dt><dd>Isolated until you review and apply them</dd>
                </dl>
              )}
              {approval.localProcess && (
                <dl className="approval-details">
                  <dt>Executable</dt><dd>{approval.localProcess.executable}</dd>
                  <dt>Script</dt><dd>{approval.localProcess.script}</dd>
                  <dt>Workspace</dt><dd>{approval.localProcess.workspace}</dd>
                  <dt>Arguments</dt><dd>{JSON.stringify(approval.localProcess.arguments)}</dd>
                  <dt>Network</dt><dd>Unavailable under this execution profile</dd>
                  <dt>Environment</dt><dd>Parent credentials are not inherited</dd>
                </dl>
              )}
              {approval.target && <code className="approval-target">{approval.target}</code>}
              <small>{approval.approvalId} · generation {approval.generation}</small>
              <div className="approval-actions">
                <button disabled={!presentation.actionable || decisionPending === approval.approvalId} onClick={() => { void decide(approval.approvalId, 'approved') }}>Approve once</button>
                <button disabled={decisionPending === approval.approvalId} onClick={() => { void decide(approval.approvalId, 'denied') }}>Deny</button>
              </div>
                </>
              })()}
            </div>
          ))}
          {decisionError && <div className="approval-decision-error" role="alert">{decisionError}</div>}
        </div>
      )}
      {runArtifacts.length > 0 && (
        <div className="artifact-list">
          <h4>Artifacts</h4>
          {runArtifacts.map((artifact) => <ArtifactCard key={artifact.id} artifact={artifact} onPreview={() => setSelectedArtifact(artifact)} />)}
        </div>
      )}
      {selectedArtifact ? <ArtifactPreviewDrawer artifact={selectedArtifact} onClose={() => setSelectedArtifact(null)} /> : null}
      {codingSession && (
        <div className={`coding-result-card state-${codingSession.state}`} aria-label="External coding session">
          <div className="coding-result-heading">
            <strong>{codingSession.state === 'ready_for_review' ? 'Coding changes ready for review' : 'Coding session'}</strong>
            <span>{codingSession.state.replace(/_/g, ' ')}</span>
          </div>
          <p>
            {codingSession.changedPaths.length} {codingSession.changedPaths.length === 1 ? 'file' : 'files'} changed
            {' · '}{codingSession.validationRefs.length} validation {codingSession.validationRefs.length === 1 ? 'run' : 'runs'}
          </p>
          <small>
            {codingSession.provider.id} {codingSession.provider.version}
            {' · '}{codingSession.codingSessionId}
            {' · '}generation {codingSession.generation}
          </small>
          {codingReconciliationNeedsAttention(codingSession.reconciliationState) && (
            <div className="coding-reconciliation">
              <p>Previous isolated coding work requires reconciliation. No changes were applied to your workspace.</p>
              <details>
                <summary>Inspect retained attempt</summary>
                <p>{codingSession.changedPaths.length > 0
                  ? `Observed isolated paths: ${codingSession.changedPaths.join(', ')}`
                  : 'No isolated file changes were observed.'}</p>
                <small>
                  Workspace {codingSession.workspace?.state || 'unavailable'}
                  {' · '}process {codingSession.process?.treeDeadVerified ? 'stopped' : 'outcome unknown'}
                </small>
              </details>
              {!codingSession.promotion && (
                <div className="approval-actions">
                  <button type="button" disabled={codingPending !== null} onClick={() => { void discardUnknownCoding() }}>
                    Discard isolated attempt
                  </button>
                </div>
              )}
            </div>
          )}
          {codingSession.reconciliationState === 'reconciled' && codingSession.state === 'failed' && (
            <div className="coding-reconciliation">Previous isolated coding attempt was reconciled and closed. A new attempt may start.</div>
          )}
          {codingSession.reconciliation?.providerReportMatches === false
            && codingSession.reconciliation.actualOutcomeKnown && (
            <div className="coding-reconciliation">
              Provider-reported changes differed from the observed repository state.
              {codingSession.validationRefs.length > 0
                ? ' Aiden used the observed diff and independent validation.'
                : ' The observed diff remains authoritative.'}
            </div>
          )}
          {codingSession.changedPaths.length > 0 && (
            <details onToggle={(event) => {
              if (event.currentTarget.open && !codingReview) void reviewCoding()
            }}>
              <summary>Review changes</summary>
              {codingReviewError && <p className="coding-reconciliation">{codingReviewError}</p>}
              {!codingReview && !codingReviewError && <p>Loading exact candidate changesâ€¦</p>}
              {codingReview?.files.map((file) => (
                <section className="coding-review-file" key={file.path}>
                  <strong>{file.operation} <code>{file.path}</code></strong>
                  {file.before !== null && <pre><code>{file.before}</code></pre>}
                  {file.after !== null && <pre><code>{file.after}</code></pre>}
                  {file.truncated && <small>Preview truncated. The durable snapshot remains authoritative.</small>}
                </section>
              ))}
            </details>
          )}
          {codingSession.promotion && ['prepared', 'approval_required'].includes(codingSession.promotion.state) && (
            <div className="approval-actions">
              <button type="button" disabled={codingPending !== null} onClick={() => { void decideCoding('apply') }}>Apply changes</button>
              <button type="button" disabled={codingPending !== null} onClick={() => { void decideCoding('discard') }}>Discard</button>
            </div>
          )}
          {codingSession.promotion?.state === 'blocked_drift' && (
            <div className="coding-reconciliation">
              <p>Target workspace changed. Review the conflict before applying.</p>
              <div className="approval-actions">
                <button type="button" disabled={codingPending !== null} onClick={() => { void decideCoding('discard') }}>
                  Discard candidate
                </button>
              </div>
            </div>
          )}
        </div>
      )}
      {browserSession && (
        <div className="browser-control-surface" aria-label="Browser control">
          <div>
            <strong>Browser</strong>
            <span>{browserSession.mode} · {browserSession.state.replace(/_/g, ' ')}</span>
          </div>
          <small>{browserSession.browserSessionId} · generation {browserSession.generation}</small>
          <div className="approval-actions">
            {browserSession.state === 'user_control'
              ? <button type="button" onClick={() => { void controlBrowser('return') }}>Return control</button>
              : ['ready', 'user_control_required'].includes(browserSession.state)
                ? <button type="button" onClick={() => { void controlBrowser('take') }}>Take control</button>
                : null}
            {['closed', 'cancelled', 'lost', 'failed'].includes(browserSession.state)
              ? <button type="button" onClick={() => { void controlBrowser('clear') }}>Clear stale session</button>
              : null}
          </div>
        </div>
      )}
    </section>
  )
}

function ChatPanel({ visible = true }: { visible?: boolean }) {
  const {
    messages, input, setInput, isStreaming, execMode, setExecMode, draftReady,
    thinking, budget,
    sendMessage, stopExecution, handleQuickUpload, addAttachmentFiles,
    attachments, removeAttachment, selectedContext,
    inputRef, kbInputRef, messagesEndRef,
    plusMenuOpen, setPlusMenuOpen,
    voiceStatus, isRecording, ttsEnabled, setTtsEnabled, recordingTimer, startRecording,
    uiMode, executionAvailable, workbenchReadOnly,
  } = useDevOS()

  useEffect(() => {
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    messagesEndRef.current?.scrollIntoView({ behavior: reducedMotion ? 'auto' : 'smooth' })
  }, [messages, messagesEndRef])

  useEffect(() => {
    inputRef.current?.focus()
  }, [inputRef])

  const handleInputChange = (e: ChangeEvent<HTMLTextAreaElement>) => {
    setInput(e.target.value)
    e.target.style.height = 'auto'
    e.target.style.height = Math.min(e.target.scrollHeight, 120) + 'px'
  }
  const activityAnchor = useMemo(() => {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      if (messages[index].role === 'assistant') return index
    }
    return messages.length
  }, [messages])
  const hasSelectedWork = selectedContext.jobId !== null

  return (
    <section style={{
      display: 'flex', flexDirection: 'column',
      flex: 1, minHeight: 0,
      overflow: 'hidden', background: 'var(--bg)', minWidth: 0,
      position: 'relative',
    }}>
      {uiMode === 'watch' && <WorkflowView />}
      {/* Messages */}
      <div style={{ flex: 1, overflowY: 'auto', padding: '24px 0', display: 'flex', flexDirection: 'column' }}>
        {messages.length === 0 ? (
          hasSelectedWork ? (
            <div className="conversation-column">
              <LiveActivitySurface />
              <div ref={messagesEndRef} />
            </div>
          ) : <EmptyState />
        ) : (
          <div className="conversation-column">
            {messages.map((msg, index) => (
              <Fragment key={msg.id}>
                {index === activityAnchor && hasSelectedWork && <LiveActivitySurface />}
                <ChatMessage message={msg} />
              </Fragment>
            ))}
            {activityAnchor === messages.length && hasSelectedWork && <LiveActivitySurface />}
            <div ref={messagesEndRef} />
          </div>
        )}
      </div>

      {/* Thinking indicator */}
      {thinking && !hasSelectedWork && (
        <div style={{
          maxWidth: 800, width: '100%', margin: '0 auto', padding: '4px 24px 2px',
          display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0,
          color: 'var(--muted)', fontSize: 13,
        }}>
          <div style={{ display: 'flex', gap: 4 }}>
            {[0, 1, 2].map(i => (
              <span key={i} style={{
                width: 6, height: 6, borderRadius: '50%',
                background: 'var(--orange)', display: 'inline-block',
                animation: `thinkingPulse 1.4s ${i * 0.2}s infinite ease-in-out`,
              }} />
            ))}
          </div>
          <span style={{ opacity: 0.7 }}>{thinking.message}</span>
          {budget && (
            <span style={{
              marginLeft: 'auto', fontSize: 11, opacity: 0.5,
              fontVariantNumeric: 'tabular-nums',
            }}>
              {budget.current}/{budget.max}
            </span>
          )}
        </div>
      )}

      {/* Input area */}
      {visible && <AppConnectionRequests />}
      <div className="workbench-composer" style={{
        borderTop: '1px solid var(--border)',
        padding: '12px 24px',
        background: 'var(--bg1)', flexShrink: 0,
      }} onDragOver={(event) => { event.preventDefault(); event.dataTransfer.dropEffect = 'copy' }} onDrop={(event) => {
        event.preventDefault()
        void addAttachmentFiles(Array.from(event.dataTransfer.files))
      }}>
        {attachments.length > 0 && (
          <div className="attachment-tray">
            {attachments.map((attachment) => (
              <span key={attachment.id} className="attachment-chip">
                <span>📎 {attachment.name}</span>
                <button type="button" aria-label={`Remove ${attachment.name}`} onClick={() => removeAttachment(attachment.id)}>×</button>
              </span>
            ))}
          </div>
        )}
        <div className="composer-row">
          <label className="composer-request-mode">
            <span className="sr-only">Request mode</span>
            <select value={execMode} onChange={event => setExecMode(event.target.value as ExecMode)} disabled={isStreaming || !draftReady}>
              <option value="auto">Auto</option><option value="chat">Chat</option><option value="work">Work</option>
            </select>
          </label>
          {/* Plus menu trigger */}
          <div style={{ position: 'relative', flexShrink: 0 }}>
            <PlusMenu />
            <button
              type="button"
              className="composer-action-trigger"
              onClick={() => setPlusMenuOpen(!plusMenuOpen)}
              title="Actions"
              aria-label="Add to request"
              aria-haspopup="menu"
              aria-expanded={plusMenuOpen}
              style={{
                width: 36, height: 36, borderRadius: 6,
                background: plusMenuOpen ? 'rgba(249,115,22,0.12)' : 'var(--bg2)',
                border: plusMenuOpen ? '1px solid rgba(249,115,22,0.35)' : '1px solid var(--border2)',
                color: plusMenuOpen ? 'var(--orange)' : 'var(--muted2)',
                cursor: 'pointer', fontSize: 18,
                display: 'flex', alignItems: 'center', justifyContent: 'center',
                transition: 'all 0.15s',
              }}
            >+</button>
          </div>
          <input
            ref={kbInputRef} type="file" multiple accept=".txt,.md,.markdown,.json,.yaml,.yml,.csv,.ts,.tsx,.js,.jsx,.py,.rs,.go,.java,.c,.cpp,.h,.hpp,.html,.css,.svg,.png,.jpg,.jpeg,.webp,.gif,.pdf"
            style={{ display: 'none' }} onChange={handleQuickUpload}
          />

          {/* Textarea */}
          <textarea
            className="composer-input"
            aria-label="Message"
            ref={inputRef}
            value={input}
            onChange={handleInputChange}
            onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendMessage() } }}
            placeholder={hasSelectedWork ? 'Add an instruction…' : 'What should Aiden take care of?'}
            rows={1}
            disabled={!draftReady || (isStreaming && hasSelectedWork)}
            style={{
              flex: 1, resize: 'none',
              background: 'transparent', border: 'none',
              borderRadius: 0, padding: '10px 2px',
              fontFamily: 'var(--sans)', fontSize: 15,
              color: 'var(--text)', outline: 'none',
              minHeight: 38, maxHeight: 120,
              transition: 'border-color 0.2s', lineHeight: 1.6,
            }}
          />

          {/* Voice input button — shown only when STT available */}
          {voiceStatus.stt && (
            <button
              onClick={startRecording}
              disabled={isStreaming}
              title={isRecording ? `Recording... ${recordingTimer}s` : 'Voice input (5s)'}
              style={{
                width: 36, height: 36, borderRadius: '50%', flexShrink: 0,
                background: isRecording ? 'rgba(239,68,68,0.15)' : 'var(--bg2)',
                border: `1px solid ${isRecording ? 'rgba(239,68,68,0.4)' : 'var(--border2)'}`,
                color: isRecording ? '#ef4444' : 'var(--muted2)',
                cursor: isStreaming ? 'not-allowed' : 'pointer',
                fontSize: isRecording ? 13 : 14,
                fontFamily: isRecording ? 'var(--mono)' : 'inherit',
                transition: 'all 0.2s',
                animation: isRecording ? 'pulse-dot 0.8s infinite' : 'none',
                display: 'flex', alignItems: 'center', justifyContent: 'center',
              }}
            >
              {isRecording ? `${recordingTimer}` : '🎤'}
            </button>
          )}

          {/* TTS toggle button — shown only when TTS available */}
          {voiceStatus.tts && (
            <button
              onClick={() => setTtsEnabled(!ttsEnabled)}
              title={ttsEnabled ? 'Disable voice responses' : 'Enable voice responses (Aiden speaks)'}
              style={{
                width: 36, height: 36, borderRadius: '50%', flexShrink: 0,
                background: ttsEnabled ? 'rgba(249,115,22,0.15)' : 'var(--bg2)',
                border: `1px solid ${ttsEnabled ? 'rgba(249,115,22,0.4)' : 'var(--border2)'}`,
                color: ttsEnabled ? 'var(--orange)' : 'var(--muted2)',
                cursor: 'pointer', fontSize: 14, transition: 'all 0.2s',
                display: 'flex', alignItems: 'center', justifyContent: 'center',
              }}
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>
            </button>
          )}

          {/* Stop / Send */}
          {(thinking || (isStreaming && hasSelectedWork)) ? (
            <button
              type="button"
              className="composer-stop"
              aria-label="Stop response"
              onClick={stopExecution}
              title="Stop"
              style={{
                width: 36, height: 36, borderRadius: '50%', flexShrink: 0,
                background: 'rgba(239,68,68,0.12)',
                border: '1px solid rgba(239,68,68,0.4)',
                color: '#ef4444',
                cursor: 'pointer', fontSize: 14, transition: 'all 0.2s',
                display: 'flex', alignItems: 'center', justifyContent: 'center',
              }}
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><rect x="4" y="4" width="16" height="16" rx="2"/></svg>
            </button>
          ) : (
            <button
              type="button"
              className="composer-send"
              aria-label="Send message"
              onClick={() => sendMessage()}
              disabled={!draftReady || (!input.trim() && attachments.length === 0) || (isStreaming && hasSelectedWork) || !executionAvailable || workbenchReadOnly}
              style={{
                width: 36, height: 36, borderRadius: '50%', flexShrink: 0,
                background: (input.trim() || attachments.length > 0) && !(isStreaming && hasSelectedWork) && executionAvailable && !workbenchReadOnly ? 'var(--orange)' : 'var(--bg3)',
                border: 'none',
                color: (input.trim() || attachments.length > 0) && !(isStreaming && hasSelectedWork) && executionAvailable && !workbenchReadOnly ? '#000' : 'var(--muted)',
                cursor: (input.trim() || attachments.length > 0) && !(isStreaming && hasSelectedWork) && executionAvailable && !workbenchReadOnly ? 'pointer' : 'not-allowed',
                fontSize: 14, transition: 'all 0.2s',
                display: 'flex', alignItems: 'center', justifyContent: 'center',
              }}
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>
            </button>
          )}
        </div>
        <AutoModeButton disabled={Boolean(thinking) || isStreaming || !executionAvailable || workbenchReadOnly} />
        {(!executionAvailable || workbenchReadOnly) && (
          <div style={{ maxWidth: 800, margin: '6px auto 0', color: 'var(--muted)', fontSize: 10 }}>
            {workbenchReadOnly
              ? 'This Workbench is read-only.'
              : 'Task execution is unavailable. Open Settings → AI & Models to connect a provider.'}
          </div>
        )}
      </div>
    </section>
  )
}

// ── GrowthCard ────────────────────────────────────────────────
// Sprint 27: shows GrowthEngine stats + UserCognition profile

function GrowthCard() {
  const [data,     setData]     = useState<any>(null)
  const [expanded, setExpanded] = useState(false)

  useEffect(() => {
    fetch('/api/growth')
      .then(r => r.json())
      .then(d => setData(d))
      .catch(() => {})

    // Refresh every 2 minutes
    const id = setInterval(() => {
      fetch('/api/growth')
        .then(r => r.json())
        .then(d => setData(d))
        .catch(() => {})
    }, 120_000)
    return () => clearInterval(id)
  }, [])

  if (!data || data.error) return null

  return (
    <div style={{
      background: 'var(--bg1)', border: '1px solid var(--border)',
      borderRadius: 10, padding: '12px 14px', margin: '8px 14px 0',
      fontFamily: 'var(--mono)', flexShrink: 0,
    }}>
      {/* Header */}
      <div
        style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', cursor: 'pointer', marginBottom: expanded ? 12 : 0 }}
        onClick={() => setExpanded(e => !e)}
      >
        <span style={{ fontSize: 10, color: 'var(--orange)', fontWeight: 600, letterSpacing: '.08em', textTransform: 'uppercase' }}>
          ⚡ Aiden is growing
        </span>
        <span style={{ fontSize: 9, color: 'var(--muted)', marginLeft: 8 }}>
          {expanded ? '▲ collapse' : '▼ expand'}
        </span>
      </div>

      {expanded && (
        <>
          {/* Key stats row */}
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 6, marginBottom: 10 }}>
            {[
              { value: data.skillsLearned,       label: 'skills' },
              { value: `${data.successRate}%`,   label: 'success' },
              { value: data.totalActions,        label: 'actions' },
            ].map((stat, i) => (
              <div key={i} style={{ textAlign: 'center', background: 'var(--bg2)', borderRadius: 6, padding: '7px 4px' }}>
                <div style={{ fontSize: 17, fontWeight: 700, color: 'var(--orange)' }}>{stat.value}</div>
                <div style={{ fontSize: 9, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '.06em' }}>{stat.label}</div>
              </div>
            ))}
          </div>

          {/* Today sub-row */}
          <div style={{ display: 'flex', gap: 10, marginBottom: 10 }}>
            <div style={{ fontSize: 9, color: 'var(--muted)' }}>
              Today: <span style={{ color: 'var(--muted2)' }}>{data.todaySuccess}/{data.todayActions} tasks succeeded</span>
            </div>
          </div>

          {/* UserCognition profile */}
          <div style={{ borderTop: '1px solid var(--border)', paddingTop: 8, marginBottom: 8 }}>
            <div style={{ fontSize: 9, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '.08em', marginBottom: 6 }}>
              Aiden thinks you prefer
            </div>
            <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' as const }}>
              {[
                data.profile?.verbosity,
                (data.profile?.technicalLevel || '') + ' technical',
                data.profile?.decisionStyle,
              ].filter(Boolean).map((tag: string, i: number) => (
                <span key={i} style={{
                  fontSize: 10, padding: '2px 7px', borderRadius: 4,
                  background: 'var(--odim)',
                  border: '1px solid rgba(249,115,22,.2)',
                  color: 'var(--orange)',
                }}>{tag}</span>
              ))}
            </div>
          </div>

          {/* Proactive pattern suggestion */}
          {data.patterns?.length > 0 && (
            <div style={{ borderTop: '1px solid var(--border)', paddingTop: 8 }}>
              <div style={{ fontSize: 10, color: 'var(--muted2)', lineHeight: 1.5 }}>
                {data.patterns[0].suggestion}
              </div>
            </div>
          )}
        </>
      )}
    </div>
  )
}

// ── NasaLiveEventsCard ────────────────────────────────────────

interface NasaEvent {
  id:         string
  title:      string
  categories: { id: string; title: string }[]
  geometry:   { date: string }[]
}

function NasaLiveEventsCard() {
  const [events,    setEvents]    = useState<NasaEvent[]>([])
  const [summary,   setSummary]   = useState('')
  const [loading,   setLoading]   = useState(true)
  const [fetchedAt, setFetchedAt] = useState(0)

  const load = useCallback(async () => {
    try {
      const res  = await fetch('/api/natural-events', {
        signal: AbortSignal.timeout(8000),
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const data = await res.json() as { events: NasaEvent[]; summary: string; fetchedAt: number }
      setEvents(data.events ?? [])
      setSummary(data.summary ?? '')
      setFetchedAt(data.fetchedAt ?? Date.now())
    } catch {
      setEvents([])
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    load()
    const id = setInterval(load, 30 * 60 * 1000)
    return () => clearInterval(id)
  }, [load])

  if (!loading && events.length === 0) return null

  const top3 = events.slice(0, 3)

  const catEmoji = (id: string) =>
    id === 'wildfires'    ? '🔥' :
    id === 'severeStorms' ? '🌪️' :
    id === 'volcanoes'    ? '🌋' :
    id === 'floods'       ? '🌊' :
    id === 'earthquakes'  ? '🫨' : '⚠️'

  return (
    <div style={{
      margin: '0 10px 10px',
      background: 'var(--bg2)',
      border: '1px solid rgba(249,115,22,0.2)',
      borderRadius: 8,
      padding: '10px 12px',
      flexShrink: 0,
      fontFamily: 'var(--mono)',
    }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, color: 'var(--orange)', fontWeight: 700 }}>
          <span>🌍</span>
          <span>NASA Live Events</span>
          {events.length > 0 && (
            <span style={{
              background: 'rgba(249,115,22,0.15)', color: 'var(--orange)',
              borderRadius: 10, padding: '1px 7px', fontSize: 9, fontWeight: 700,
            }}>{events.length}</span>
          )}
        </div>
        {fetchedAt > 0 && (
          <span style={{ fontSize: 9, color: 'var(--muted)' }}>
            {new Date(fetchedAt).toLocaleTimeString('en', { hour: '2-digit', minute: '2-digit', hour12: false })}
          </span>
        )}
      </div>

      {loading ? (
        <div style={{ fontSize: 10, color: 'var(--muted)', textAlign: 'center', padding: '4px 0' }}>fetching…</div>
      ) : top3.length === 0 ? (
        <div style={{ fontSize: 10, color: 'var(--muted)' }}>No active high-impact events</div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
          {top3.map(ev => {
            const catId  = ev.categories?.[0]?.id ?? ''
            const emoji  = catEmoji(catId)
            const latest = ev.geometry?.[ev.geometry.length - 1]
            const date   = latest?.date
              ? new Date(latest.date).toLocaleDateString('en-IN', { month: 'short', day: 'numeric' })
              : ''
            return (
              <div key={ev.id} style={{ display: 'flex', gap: 6, alignItems: 'flex-start' }}>
                <span style={{ fontSize: 13, flexShrink: 0, lineHeight: '16px' }}>{emoji}</span>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 10, color: 'var(--text)', lineHeight: 1.4, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {ev.title}
                  </div>
                  <div style={{ fontSize: 9, color: 'var(--muted)', marginTop: 1 }}>
                    {ev.categories?.[0]?.title ?? catId}{date ? ` · ${date}` : ''}
                  </div>
                </div>
              </div>
            )
          })}
          {events.length > 3 && (
            <div style={{ fontSize: 9, color: 'var(--muted)', marginTop: 2 }}>
              +{events.length - 3} more active events
            </div>
          )}
        </div>
      )}
    </div>
  )
}

// ── StatusBar (replaces ActivityBar + DisclaimerBar) ─────────

function StatusBar() {
  const { activeProvider, activeJobs, executionAvailable, runtimeConnection, updateBanner, setSettingsOpen, setSettingsTab } = useDevOS()
  const activeExecutionCount = foregroundExecutionCount(activeJobs)
  const providerKey = (activeProvider ?? '').toLowerCase()
  const localProvider = providerKey === 'ollama'
  const providerReady = runtimeConnection === 'connected' && executionAvailable && Boolean(activeProvider)
  const privacyStatus = providerReady
    ? localProvider ? 'Local workspace · Ollama configured'
      : providerKey === 'custom_openai' ? 'Local workspace · Custom endpoint configured'
      : providerKey === 'aiden-managed' ? 'Local workspace · Managed TEST selected'
      : 'Local workspace · Model configured'
    : runtimeConnection === 'reconnecting'
      ? 'Local workspace · Reconnecting'
      : 'Local workspace · Model setup required'

  return (
    <div className="system-awareness-strip" style={{
      height: 24, display: 'flex', alignItems: 'center', justifyContent: 'center',
      gap: 10, flexShrink: 0,
      background: 'var(--bg1)', borderTop: '1px solid var(--border)',
      fontFamily: 'var(--mono)', fontSize: 9, color: 'var(--muted)',
      userSelect: 'none',
    }}>
      {activeExecutionCount > 0 && <span>{activeExecutionCount} active</span>}
      {activeExecutionCount > 0 && <span style={{ color: 'var(--border2)' }}>·</span>}
      <button
        type="button"
        className="status-privacy"
        onClick={() => { setSettingsTab('privacy'); setSettingsOpen(true) }}
      >{privacyStatus}</button>
      {updateBanner && (
        <>
          <span style={{ color: 'var(--border2)' }}>·</span>
          <span
            onClick={() => { setSettingsOpen(true); setSettingsTab('updates') }}
            style={{ color: 'var(--orange)', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 3 }}
          >
            ⬆ Update v{updateBanner.version}
          </span>
        </>
      )}
    </div>
  )
}

// ── MemoryView ────────────────────────────────────────────────

function MemoryView() {
  const { sendMessage, setChannelModal } = useDevOS()
  const askAiden = (request: string) => {
    setChannelModal(null)
    sendMessage(request)
  }
  return (
    <div style={{ fontFamily: 'var(--mono)', fontSize: 12, color: 'var(--muted2)' }}>
      <p style={{ margin: '0 0 12px', lineHeight: 1.6 }}>
        Memory is managed by Aiden&apos;s task authority. Review or change it through Chat so the source, approval and result remain attributable.
      </p>
      <div style={{ display: 'grid', gap: 8 }}>
        <button type="button" className="nav-btn" onClick={() => askAiden('Show the harmless preferences currently stored in memory, including their source and whether any entries conflict.')}>Review memory</button>
        <button type="button" className="nav-btn" onClick={() => askAiden('Help me correct a stored preference. First show the current value and its source, then ask what should replace it.')}>Correct a preference</button>
      </div>
    </div>
  )
}

// ── SkillsManager ─────────────────────────────────────────────

const SOURCE_COLORS: Record<string, string> = {
  Bundled: 'var(--orange)',
  Workspace: 'var(--blue)',
  Learned: 'var(--green)',
  'Third-party': 'var(--violet)',
  Installed: 'var(--muted2)',
}

type PresentedSkill = ReturnType<typeof projectWorkbenchSkill>
type SkillSourceFilter = 'all' | PresentedSkill['source']

function managedSkillName(version: aiden.WorkbenchSkillVersion): string {
  const frontmatter = version.canonicalSpec.frontmatter
  if (!frontmatter || typeof frontmatter !== 'object') return version.skillId
  const name = (frontmatter as Record<string, unknown>).name
  return typeof name === 'string' && name.trim() ? name.trim() : version.skillId
}

function SkillsManager() {
  const { capabilities } = useDevOS()
  const [skills, setSkills] = useState<PresentedSkill[]>(() => (capabilities?.skills ?? []).map(projectWorkbenchSkill))
  const [loading, setLoading] = useState(capabilities === null)
  const [filter, setFilter] = useState<SkillSourceFilter>('all')
  const [query, setQuery] = useState('')
  const [visibleLimit, setVisibleLimit] = useState(24)
  const [intelligence, setIntelligence] = useState<aiden.WorkbenchSkillIntelligenceSnapshot | null>(null)
  const [review, setReview] = useState<aiden.WorkbenchSkillCandidateReview | null>(null)
  const [draftEdits, setDraftEdits] = useState<Record<string, { description: string; operations: string[] }>>({})
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    setSkills((capabilities?.skills ?? []).map(projectWorkbenchSkill))
    setLoading(capabilities === null)
  }, [capabilities])

  const refresh = useCallback(async () => {
    setError('')
    try { setIntelligence(await aiden.loadSkillIntelligence()) }
    catch (cause) { setError(cause instanceof Error ? cause.message : 'Skill Intelligence is unavailable') }
  }, [])

  useEffect(() => { void refresh() }, [refresh])

  const act = async (identity: string, operation: () => Promise<aiden.WorkbenchSkillIntelligenceSnapshot>) => {
    setBusy(identity); setError('')
    try { setIntelligence(await operation()); setReview(null) }
    catch (cause) { setError(cause instanceof Error ? cause.message : 'Skill operation failed') }
    finally { setBusy(null) }
  }

  const openCandidate = async (candidate: aiden.WorkbenchSkillCandidate) => {
    setBusy(`candidate:${candidate.id}`); setError('')
    try { setReview(await aiden.loadSkillCandidate(candidate.id)) }
    catch (cause) { setError(cause instanceof Error ? cause.message : 'Candidate review is unavailable') }
    finally { setBusy(null) }
  }

  const createDraft = async (candidate: aiden.WorkbenchSkillCandidate) => {
    const evidence = Array.from(new Set((review?.candidate.id === candidate.id ? review.traces : [])
      .flatMap((trace) => trace.evidenceIds)))
    await act(`candidate:${candidate.id}`, () => aiden.createSkillDraft({
      candidateId: candidate.id,
      name: candidate.proposedName,
      description: candidate.purpose,
      steps: candidate.steps,
      capabilityRequirements: candidate.capabilityRequirements,
      composition: candidate.steps.flatMap((step) => step.childSkillVersionId ? [step.childSkillVersionId] : []),
      expectedEvidence: evidence,
    }))
  }

  const visible = (filter === 'all' ? skills : skills.filter(s => s.source === filter))
    .filter((skill) => `${skill.name} ${skill.description ?? ''}`.toLowerCase().includes(query.trim().toLowerCase()))
  useEffect(() => { setVisibleLimit(24) }, [filter, query])
  const counts  = skills.reduce((acc: Record<string, number>, s) => {
    acc[s.source] = (acc[s.source] || 0) + 1; return acc
  }, {})
  const candidates = intelligence?.candidates.filter((candidate) => candidate.state === 'candidate' || candidate.state === 'stale') ?? []
  const drafts = intelligence?.drafts.filter((draft) => draft.state !== 'archived') ?? []
  const evaluationsFor = (draft: aiden.WorkbenchSkillDraft) => (intelligence?.evaluations ?? [])
    .filter((evaluation) => evaluation.draftId === draft.id && evaluation.draftDigest === draft.digest)
    .sort((left, right) => right.startedAt - left.startedAt)
  const approvalFor = (draft: aiden.WorkbenchSkillDraft, evaluation?: aiden.WorkbenchSkillEvaluation) =>
    intelligence?.approvals.find((approval) => approval.draftId === draft.id
      && approval.draftDigest === draft.digest
      && (!evaluation || approval.evaluationDigest === evaluation.digest))
  const sectionTitle: CSSProperties = {
    margin: '18px 0 8px', color: 'var(--muted)', fontSize: 9,
    letterSpacing: '0.12em', textTransform: 'uppercase',
  }
  const card: CSSProperties = {
    padding: '10px 12px', marginBottom: 6, background: 'var(--bg)',
    border: '1px solid var(--border)', borderRadius: 6, minWidth: 0,
  }
  const button: CSSProperties = {
    padding: '4px 9px', borderRadius: 4, border: '1px solid var(--border2)',
    background: 'var(--bg2)', color: 'var(--text)', fontSize: 10, cursor: 'pointer',
  }

  return (
    <div style={{ fontSize: 13 }}>
      {error && <div role="alert" style={{ marginBottom: 10, color: 'var(--red)', lineHeight: 1.4 }}>{error}</div>}

      <div style={sectionTitle}>Active Skills</div>
      {!intelligence?.active.length && (
        <div style={{ ...card, color: 'var(--muted2)' }}>No reviewed managed Skill is active. Existing Skills continue to work normally.</div>
      )}
      {intelligence?.active.map((item) => (
        <div key={item.pointer.skillId} style={card}>
          <div style={{ display: 'flex', gap: 8, alignItems: 'flex-start', justifyContent: 'space-between', flexWrap: 'wrap' }}>
            <div style={{ minWidth: 0 }}>
              <div style={{ color: 'var(--text)', fontWeight: 600 }}>{managedSkillName(item.version)} · Version {item.version.version}</div>
              <div style={{ color: item.health.state === 'degraded' ? 'var(--red)' : item.health.state === 'healthy' ? '#34d399' : 'var(--muted2)', marginTop: 2 }}>
                {item.health.state.replaceAll('_', ' ')} · {item.health.successes} verified · {item.health.failures} failed · {item.health.unknowns} unknown
              </div>
              <div style={{ color: 'var(--muted)', marginTop: 3, overflowWrap: 'anywhere' }}>
                Capabilities: {item.version.capabilityRequirements.map((requirement) => `${requirement.capabilityId}${requirement.versionRange ? ` ${requirement.versionRange}` : ''}`).join(', ') || 'No managed Capability prerequisite'}
                {' · '}{item.pointer.driftState} · {item.version.digest.slice(0, 12)}
              </div>
              {item.version.evaluationId && (
                <div style={{ color: 'var(--muted)', marginTop: 3 }}>
                  Evaluated {new Date(intelligence.evaluations.find((entry) => entry.id === item.version.evaluationId)?.completedAt ?? item.version.createdAt).toLocaleString()}
                </div>
              )}
              {item.pointer.driftState !== 'clean' && (
                <div style={{ color: 'var(--red)', marginTop: 5 }}>
                  Skill changed outside Aiden. The modified version will not be used until reviewed.
                </div>
              )}
              {item.rollbackTarget && (
                <div style={{ color: 'var(--muted)', marginTop: 5, overflowWrap: 'anywhere' }}>
                  Rollback available: v{item.rollbackTarget.version} · {item.rollbackTarget.digest.slice(0, 12)}
                </div>
              )}
            </div>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              {item.rollbackTarget && <button type="button" style={button} disabled={busy !== null}
                onClick={() => void act(`rollback:${item.pointer.skillId}`, () => aiden.rollbackManagedSkill(item.pointer.skillId, item.rollbackTarget!.id))}>Rollback to v{item.rollbackTarget!.version}</button>}
              <button type="button" style={{ ...button, color: 'var(--red)' }} disabled={busy !== null}
                onClick={() => void act(`disable:${item.pointer.skillId}`, () => aiden.disableManagedSkill(item.pointer.skillId))}>Disable</button>
            </div>
          </div>
        </div>
      ))}

      <div style={sectionTitle}>Candidates</div>
      {!intelligence?.enabled && (
        <div style={{ ...card, color: 'var(--muted2)' }}>Skill Intelligence creation is unavailable in this edition. Existing Skills remain inspectable.</div>
      )}
      {intelligence && candidates.length === 0 && (
        <div style={{ ...card, color: 'var(--muted2)' }}>No candidate is waiting. Zero candidates is healthy.</div>
      )}
      {candidates.map((candidate) => (
        <div key={candidate.id} style={card}>
          <div style={{ color: 'var(--text)', fontWeight: 600 }}>{candidate.proposedName}</div>
          <div style={{ color: 'var(--muted2)', marginTop: 3, lineHeight: 1.45 }}>{candidate.purpose}</div>
          <div style={{ color: 'var(--muted)', marginTop: 5 }}>
            {candidate.positiveTraceIds.length} verified runs · {candidate.negativeTraceIds.length} failed variants · {candidate.state === 'stale' ? 'Sources changed; review required' : 'Candidate is inert'}
          </div>
          <button type="button" style={{ ...button, marginTop: 8 }} disabled={busy !== null}
            onClick={() => void openCandidate(candidate)}>Review candidate</button>
        </div>
      ))}

      {review && (
        <div style={{ ...card, borderColor: 'rgba(249,115,22,0.45)' }}>
          <div style={{ color: 'var(--orange)', fontWeight: 600 }}>Why Aiden noticed this</div>
          <div style={{ color: 'var(--muted2)', marginTop: 4 }}>
            The same verified sequence was used {review.pattern.verifiedCount} times in this scope.
            {review.pattern.failureCount > 0 ? ` ${review.pattern.failureCount} failed variant is retained for review.` : ''}
          </div>
          <div style={{ color: 'var(--muted)', marginTop: 5 }}>
            Scope: {review.candidate.scopeId} · {review.candidate.positiveTraceIds.length} positive · {review.candidate.negativeTraceIds.length} negative
          </div>
          <div style={{ marginTop: 8 }}>
            {review.candidate.steps.map((step, index) => (
              <div key={step.id} style={{ color: 'var(--text)', padding: '2px 0' }}>{index + 1}. {step.operation}</div>
            ))}
          </div>
          <div style={{ color: 'var(--muted)', marginTop: 7, overflowWrap: 'anywhere' }}>
            Evidence: {review.traces.flatMap((trace) => trace.evidenceIds).join(', ') || 'No raw evidence content is exposed'}
          </div>
          <div style={{ color: 'var(--muted)', marginTop: 5, overflowWrap: 'anywhere' }}>
            Capabilities: {review.candidate.capabilityRequirements.map((requirement) => `${requirement.capabilityId}${requirement.versionRange ? ` ${requirement.versionRange}` : ''}`).join(', ') || 'No managed Capability prerequisite'}
          </div>
          <div style={{ color: 'var(--muted)', marginTop: 5 }}>
            Security: declarative, inert, and subject to deterministic scan before approval.
          </div>
          <div style={{ display: 'flex', gap: 6, marginTop: 9, flexWrap: 'wrap' }}>
            <button type="button" style={button} disabled={!intelligence?.enabled || busy !== null || review.candidate.state !== 'candidate'}
              onClick={() => void createDraft(review.candidate)}>Accept as inert draft</button>
            <button type="button" style={{ ...button, color: 'var(--red)' }} disabled={!intelligence?.enabled || busy !== null || review.candidate.state !== 'candidate'}
              onClick={() => void act(`dismiss:${review.candidate.id}`, () => aiden.dismissSkillCandidate(review.candidate.id, review.candidate.stateVersion))}>Dismiss candidate</button>
            <button type="button" style={button} onClick={() => setReview(null)}>Close</button>
          </div>
        </div>
      )}

      <div style={sectionTitle}>Needs review</div>
      {drafts.length === 0 && <div style={{ ...card, color: 'var(--muted2)' }}>No draft or approval needs review.</div>}
      {drafts.map((draft) => {
        const evaluations = evaluationsFor(draft)
        const evaluation = evaluations[0]
        const approval = approvalFor(draft, evaluation)
        const edit = draftEdits[draft.id] ?? { description: draft.description, operations: draft.steps.map((step) => step.operation) }
        return (
          <div key={draft.id} style={card}>
            <div style={{ display: 'flex', gap: 8, justifyContent: 'space-between', flexWrap: 'wrap' }}>
              <span style={{ color: 'var(--text)', fontWeight: 600 }}>{draft.name}</span>
              <span style={{ color: 'var(--muted)' }}>{draft.state} · Draft is inert</span>
            </div>
            <textarea aria-label={`Description for ${draft.name}`} value={edit.description}
              onChange={(event) => setDraftEdits((current) => ({ ...current, [draft.id]: { ...edit, description: event.target.value } }))}
              style={{ width: '100%', boxSizing: 'border-box', marginTop: 8, minHeight: 52, resize: 'vertical', background: 'var(--bg2)', color: 'var(--text)', border: '1px solid var(--border)', borderRadius: 4, padding: 7, fontFamily: 'var(--mono)', fontSize: 11 }} />
            {edit.operations.map((operation, index) => (
              <input key={draft.steps[index]?.id ?? index} aria-label={`Step ${index + 1}`} value={operation}
                onChange={(event) => setDraftEdits((current) => ({ ...current, [draft.id]: { ...edit, operations: edit.operations.map((value, cursor) => cursor === index ? event.target.value : value) } }))}
                style={{ width: '100%', boxSizing: 'border-box', marginTop: 5, background: 'var(--bg2)', color: 'var(--text)', border: '1px solid var(--border)', borderRadius: 4, padding: 6, fontFamily: 'var(--mono)', fontSize: 11 }} />
            ))}
            <div style={{ display: 'flex', gap: 6, marginTop: 8, flexWrap: 'wrap' }}>
              <button type="button" style={button} disabled={!intelligence?.enabled || busy !== null}
                onClick={() => void act(`edit:${draft.id}`, () => aiden.updateSkillDraft(draft.id, {
                  expectedVersion: draft.stateVersion,
                  description: edit.description,
                  steps: draft.steps.map((step, index) => ({ ...step, operation: edit.operations[index] ?? step.operation })),
                }))}>Save draft</button>
              <button type="button" style={button} disabled={!intelligence?.enabled || busy !== null}
                onClick={() => void act(`evaluate:${draft.id}`, () => aiden.evaluateSkillDraft(draft.id))}>Deterministic evaluation</button>
              {evaluation?.passed && !approval && (
                <button type="button" style={button} disabled={!intelligence?.enabled || busy !== null}
                  onClick={() => void act(`approval:${draft.id}`, () => aiden.requestSkillApproval(draft.id, evaluation.id))}>Request exact approval</button>
              )}
            </div>
            <div style={{ color: 'var(--muted)', marginTop: 7 }}>Evaluation does not activate this Skill.</div>
            {evaluation && (
              <div style={{ marginTop: 8 }}>
                {evaluation.checks.map((check) => (
                  <div key={check.code} style={{ color: check.passed ? '#34d399' : 'var(--red)', padding: '2px 0' }}>
                    {check.passed ? '✓' : '×'} {check.detail}
                  </div>
                ))}
              </div>
            )}
            {approval?.state === 'pending' && (
              <div style={{ marginTop: 9, padding: 8, border: '1px solid rgba(249,115,22,0.4)', borderRadius: 4 }}>
                <div style={{ color: 'var(--orange)' }}>Approve exact draft</div>
                <div style={{ color: 'var(--muted)', marginTop: 3, overflowWrap: 'anywhere' }}>
                  Draft {approval.draftDigest.slice(0, 12)} · Evaluation {approval.evaluationDigest.slice(0, 12)} · Scope {approval.scopeId}
                </div>
                <div style={{ color: 'var(--muted)', marginTop: 3, overflowWrap: 'anywhere' }}>
                  Capabilities: {draft.capabilityRequirements.map((requirement) => `${requirement.capabilityId}${requirement.versionRange ? ` ${requirement.versionRange}` : ''}`).join(', ') || 'No managed Capability prerequisite'}
                </div>
                <div style={{ display: 'flex', gap: 6, marginTop: 7 }}>
                  <button type="button" style={button} disabled={busy !== null}
                    onClick={() => void act(`approve:${approval.id}`, () => aiden.decideSkillApproval(approval.id, { decision: 'approved', draftDigest: approval.draftDigest, evaluationDigest: approval.evaluationDigest }))}>Approve</button>
                  <button type="button" style={{ ...button, color: 'var(--red)' }} disabled={busy !== null}
                    onClick={() => void act(`deny:${approval.id}`, () => aiden.decideSkillApproval(approval.id, { decision: 'denied', draftDigest: approval.draftDigest, evaluationDigest: approval.evaluationDigest }))}>Deny</button>
                </div>
              </div>
            )}
            {approval?.state === 'approved' && (
              <button type="button" style={{ ...button, marginTop: 9, color: '#34d399' }} disabled={busy !== null}
                onClick={() => void act(`activate:${approval.id}`, () => aiden.activateSkillApproval(approval.id))}>Activate approved version</button>
            )}
            {approval?.state === 'denied' && <div style={{ color: 'var(--red)', marginTop: 8 }}>Activation denied. No active version was created.</div>}
          </div>
        )
      })}

      <div style={sectionTitle}>History</div>
      {!intelligence?.active.some((item) => item.versions.length > 0) && (
        <div style={{ ...card, color: 'var(--muted2)' }}>No reviewed version history yet.</div>
      )}
      {intelligence?.active.flatMap((item) => item.versions.map((version) => (
        <div key={version.id} style={{ ...card, display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
          <span style={{ color: 'var(--text)' }}>{managedSkillName(version)} · Version {version.version} · {version.sourceKind}</span>
          <span style={{ color: 'var(--muted)', overflowWrap: 'anywhere' }}>{version.digest.slice(0, 16)} · {new Date(version.createdAt).toLocaleString()}</span>
        </div>
      )))}

      <div style={sectionTitle}>Existing Skills</div>
      <input className="aiden-field" type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search Skills" aria-label="Search Skills" style={{ marginBottom: 9 }} />
      <div style={{ display: 'flex', gap: 6, marginBottom: 12, flexWrap: 'wrap' }}>
        {(['all', 'Bundled', 'Learned', 'Workspace', 'Third-party', 'Installed'] as const).map(f => {
          const count = f === 'all' ? skills.length : (counts[f] || 0)
          if (f !== 'all' && count === 0) return null
          return (
            <button key={f} type="button" onClick={() => setFilter(f)} style={{
              padding: '3px 8px', borderRadius: 4, cursor: 'pointer',
              border: `1px solid ${filter === f ? (f === 'all' ? 'var(--orange)' : SOURCE_COLORS[f]) : 'var(--border)'}`,
              background: filter === f ? 'rgba(255,255,255,0.05)' : 'transparent',
              color: filter === f ? (f === 'all' ? 'var(--orange)' : SOURCE_COLORS[f]) : 'var(--muted2)',
              fontSize: 10,
            }}>{f} ({count})</button>
          )
        })}
        <button type="button" onClick={() => void refresh()} disabled={busy !== null} style={{
          marginLeft: 'auto', padding: '3px 10px', borderRadius: 4,
          border: '1px solid var(--border)', background: 'transparent',
          color: 'var(--muted2)', fontSize: 10, cursor: 'pointer',
        }}>⟲ Refresh</button>
      </div>

      {loading && <div style={{ color: 'var(--muted)', textAlign: 'center', padding: 20 }}>Loading skills…</div>}
      {!loading && visible.length === 0 && (
        <div style={{ color: 'var(--muted)', textAlign: 'center', padding: 20 }}>No skills found</div>
      )}
      {visible.slice(0, visibleLimit).map((skill) => {
        const srcColor   = SOURCE_COLORS[skill.source] || 'var(--muted)'
        return (
          <div key={skill.name} style={{
            padding: '10px 12px', marginBottom: 6,
            background: 'var(--bg)',
            border: '1px solid var(--border)',
            borderRadius: 6, opacity: skill.usable ? 1 : 0.72,
            transition: 'opacity 0.2s',
          }}>
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 2 }}>
                  <span style={{ color: 'var(--text)', fontWeight: 600 }}>{skill.name}</span>
                  <span style={{ fontSize: 9, color: srcColor, border: `1px solid ${srcColor}`, borderRadius: 3, padding: '0 4px', opacity: 0.8 }}>{skill.source}</span>
                  {skill.version && <span style={{ fontSize: 9, color: 'var(--muted)', opacity: 0.6 }}>v{skill.version}</span>}
                </div>
                <div style={{ color: 'var(--muted2)', fontSize: 11, lineHeight: 1.4 }}>{skill.description || '—'}</div>
              </div>
              <StatusBadge tone={skill.status === 'Enabled' ? 'ready' : skill.status === 'Needs review' || skill.status === 'Needs setup' ? 'attention' : 'disabled'}>{skill.status}</StatusBadge>
            </div>
          </div>
        )
      })}
      {visible.length > visibleLimit && (
        <button type="button" className="nav-btn" onClick={() => setVisibleLimit((limit) => limit + 24)}>Show more · {visible.length - visibleLimit} remaining</button>
      )}
    </div>
  )
}

// ── MCPView ───────────────────────────────────────────────────

function MCPView() {
  const [snapshot, setSnapshot] = useState<aiden.WorkbenchExternalProtocolSnapshot | null>(null)
  const [management, setManagement] = useState<aiden.McpManagementSnapshot | null>(null)
  const [review, setReview] = useState<aiden.McpManagementPreview | null>(null)
  const [changing, setChanging] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [workingTask, setWorkingTask] = useState<string | null>(null)
  const refresh = useCallback(async () => {
    try {
      setSnapshot(await aiden.loadWorkbenchExternalProtocols())
      setManagement(await aiden.loadMcpManagement().catch(() => null))
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'External protocol status is unavailable.')
    }
  }, [])
  useEffect(() => { void refresh() }, [refresh])
  const authorizationPending = Boolean(management?.authorization && ['preparing', 'waiting', 'saving', 'connecting'].includes(management.authorization.state))
  useEffect(() => {
    if (!authorizationPending) return
    const timer = window.setInterval(() => void refresh(), 1500)
    return () => window.clearInterval(timer)
  }, [authorizationPending, refresh])
  const previewChange = async (name: string, action: aiden.McpManagementAction) => {
    setChanging(true); setError(null); setNotice(null); setReview(null)
    try { setReview(await aiden.previewMcpChange(name, action)) }
    catch (cause) { setError(cause instanceof Error ? cause.message : 'Connection review is unavailable.') }
    finally { setChanging(false) }
  }
  const confirmChange = async () => {
    if (!review) return
    setChanging(true); setError(null)
    try {
      await aiden.confirmMcpChange(review.confirmationId)
      setNotice(`${review.name}: ${review.action === 'authorize' ? 'authorization started; waiting for the verified provider result.' : 'connection change completed.'}`)
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Connection change failed.') }
    finally { setReview(null); setChanging(false); void refresh() }
  }
  const controlTask = useCallback(async (recordId: string, action: 'cancel' | 'reconcile') => {
    setWorkingTask(`${recordId}:${action}`)
    try {
      if (action === 'cancel') await aiden.cancelExternalRemoteTask(recordId)
      else await aiden.reconcileExternalRemoteTask(recordId)
      await refresh()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : `RemoteTask ${action} failed.`)
    } finally {
      setWorkingTask(null)
    }
  }, [refresh])

  const card: CSSProperties = {
    padding: '10px 12px', marginBottom: 8, background: 'var(--bg)',
    border: '1px solid var(--border)', borderRadius: 6, overflowWrap: 'anywhere',
  }
  const fact: CSSProperties = { color: 'var(--muted2)', lineHeight: 1.55 }
  return (
    <div style={{ fontSize: 13 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, marginBottom: 12 }}>
        <div>
          <div style={{ color: 'var(--text)', fontWeight: 600 }}>External protocols</div>
          <div style={{ color: 'var(--muted3)', fontSize: 13 }}>Connection health, available access, and reviews that need you.</div>
        </div>
        <button type="button" onClick={() => { void refresh() }} className="nav-btn">Refresh</button>
      </div>
      {error && <div style={{ ...card, color: 'var(--red)' }}>{error}</div>}
      {notice && <div role="status" style={card}>{notice}</div>}
      {review && <section aria-label="Review MCP connection change" style={card}>
        <strong>{review.action === 'review' ? 'Review capabilities' : review.action === 'remove' ? 'Remove connection' : review.action === 'add' ? 'Add server' : review.action === 'authorize' ? 'Authorize server' : 'Reconnect server'} · {review.name}</strong>
        <p style={fact}>{review.description}</p>
        {review.tools.length > 0 && <ul>{review.tools.map((tool, index) => <li key={`${tool.name}:${index}`}>{tool.name} · {tool.effect}</li>)}</ul>}
        {review.configuration && <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: 12 }}>{JSON.stringify(review.configuration, null, 2)}</pre>}
        <p style={fact}>This confirmation expires in two minutes. Changed configuration or capabilities require a new review.</p>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button type="button" className="nav-btn" disabled={changing} onClick={() => void confirmChange()}>Confirm {review.action}</button>
          <button type="button" className="nav-btn" disabled={changing} onClick={() => setReview(null)}>Cancel</button>
        </div>
      </section>}
      {management?.authorization && <section aria-label="MCP provider authorization" style={card}>
        <strong>{management.authorization.name} · {management.authorization.state}</strong>
        <p role="status">{management.authorization.message}</p>
        {management.authorization.state === 'waiting' && management.authorization.url && <>
          <a className="nav-btn" href={management.authorization.url} target="_blank" rel="noopener noreferrer">Open provider authorization</a>
          {management.authorization.userCode && <p>Provider code: <code>{management.authorization.userCode}</code></p>}
          <p style={fact}>Only approve permissions you understand. Closing this panel does not cancel the request; use Cancel authorization.</p>
        </>}
        {['preparing', 'waiting'].includes(management.authorization.state) && <button type="button" className="nav-btn" disabled={changing} onClick={() => {
          const request = management.authorization; if (!request) return
          setChanging(true); setError(null)
          void aiden.cancelMcpAuthorization(request.id).then(setManagement).catch(cause => setError(cause instanceof Error ? cause.message : 'Cancellation failed')).finally(() => setChanging(false))
        }}>Cancel authorization</button>}
      </section>}
      {!snapshot && !error && <div style={{ color: 'var(--muted)', padding: 12 }}>Loading protocol status…</div>}
      {snapshot && <>
        <div style={{ fontSize: 10, color: 'var(--muted2)', textTransform: 'uppercase', letterSpacing: '0.1em', marginBottom: 6 }}>
          MCP connections
        </div>
        <div style={card}>
          <strong>Manage trusted servers</strong>
          <p style={fact}>Add a server, authorize through its provider, reconnect, review changed capabilities, or remove a saved connection here. Servers without supported OAuth registration may need a registered public client ID through <code>/mcp catalog</code> first. The same authorization is available in CLI with <code>/mcp auth &lt;name&gt;</code>. Never paste credentials into Chat.</p>
          {management?.available && <McpSetupForm disabled={changing || review !== null || authorizationPending} onPreview={setReview} />}
          {!management && <div style={fact}>Connection controls are unavailable in this runtime. Status remains available below.</div>}
          {management?.servers.filter(server => !snapshot.mcp.servers.some(live => live.name === server.name)).map(server => <div key={server.name} style={{ padding: '8px 0', borderTop: '1px solid var(--border)' }}>
            <strong>{server.name}</strong> · {server.status}
            {server.status === 'needs-auth' && <p style={fact}>Provider authorization is required. Reconnecting alone cannot sign you in.</p>}
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 6 }}>
              {server.actions.map(action => <button key={action} type="button" className="nav-btn" disabled={changing || review !== null} aria-label={`${action} ${server.name}`} onClick={() => void previewChange(server.name, action)}>{action === 'review' ? 'Review capabilities' : action === 'remove' ? 'Remove' : 'Reconnect'}</button>)}
            </div>
          </div>)}
        </div>
        {snapshot.mcp.servers.length === 0
          ? <div style={card}><strong style={{ color: 'var(--text)' }}>No MCP servers</strong><div style={fact}>Connect a trusted server when you want Aiden to use its tools or resources.</div></div>
          : snapshot.mcp.servers.map((server) => (
            <div key={server.name} style={card}>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                <strong style={{ color: 'var(--text)' }}>{server.name}</strong>
                <StatusBadge tone={presentMcpConnection(server).tone}>{presentMcpConnection(server).label}</StatusBadge>
              </div>
              <div style={fact}>{server.readToolCount} read-only tools available{server.resourcesAvailable ? ' · resources available' : ''}</div>
              <div style={fact}>{server.mutationBlocked ? 'Mutation is blocked until the connection review is complete.' : 'Mutation requires normal Aiden approval.'}</div>
              {server.authState === 'required' && <p style={fact}>Provider authorization is required. Reconnecting alone cannot sign you in.</p>}
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8 }}>
                {management?.servers.find(item => item.name === server.name)?.actions.map(action => <button key={action} type="button" className="nav-btn" disabled={changing || review !== null} aria-label={`${action} ${server.name}`} onClick={() => void previewChange(server.name, action)}>{action === 'review' ? 'Review capabilities' : action === 'remove' ? 'Remove' : 'Reconnect'}</button>)}
              </div>
              <details style={{ marginTop: 8 }}><summary>Advanced details</summary><div style={{ ...fact, marginTop: 6 }}>{server.endpoint}</div><div style={fact}>{server.transport} · protocol {server.protocolVersion ?? 'not negotiated'} · auth {server.authState}</div><div style={fact}>trust {server.trustState} · identity {server.identityId ?? 'not observed'}</div><div style={fact}>capabilities {server.capabilityChange} · {server.toolCount} total tools · {server.mutationToolCount} mutating</div></details>
            </div>
          ))}

        <div style={{ fontSize: 10, color: 'var(--muted2)', textTransform: 'uppercase', letterSpacing: '0.1em', margin: '18px 0 6px' }}>
          A2A Preview
        </div>
        <div style={{ ...card, color: 'var(--muted2)' }}><strong style={{ color: 'var(--text)' }}>Read-only delegation</strong><div style={{ marginTop: 4 }}>Mutation delegation is disabled. Local verification is always required.</div><details style={{ marginTop: 8 }}><summary>Advanced details</summary><div style={{ ...fact, marginTop: 6 }}>Protocol {snapshot.a2a.protocolVersion} · {snapshot.a2a.binding} · {snapshot.entitlements.a2aPreview ? 'available in this edition' : 'not available in this edition'}</div><div style={fact}>Agent Card claims do not grant authority.</div></details></div>
        {snapshot.a2a.agents.length === 0
          ? <div style={card}><strong style={{ color: 'var(--text)' }}>No A2A agents</strong><div style={fact}>No read-only delegation target is configured.</div></div>
          : snapshot.a2a.agents.map((agent) => (
            <div key={agent.identityId} style={card}>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}><strong style={{ color: 'var(--text)' }}>{agent.name}</strong><span style={{ color: agent.reviewRequired ? 'var(--orange)' : 'var(--green)' }}>{agent.reviewRequired ? 'Review required' : 'Ready for read-only work'}</span></div>
              <details style={{ marginTop: 8 }}><summary>Advanced details</summary><div style={{ ...fact, marginTop: 6 }}>{agent.endpoint}</div><div style={fact}>trust {agent.trustState} · identity {agent.identityId}</div><div style={fact}>capabilities {agent.capabilityChange}</div></details>
            </div>
          ))}
        {snapshot.a2a.recoverableTasks.length > 0 && <details style={card}><summary>Recoverable remote work · {snapshot.a2a.recoverableTasks.length}</summary>{snapshot.a2a.recoverableTasks.map((task) => (
          <div key={task.recordId} style={{ marginTop: 9, paddingTop: 9, borderTop: '1px solid var(--border)' }}>
            <strong style={{ color: 'var(--text)' }}>RemoteTask {task.recordId}</strong>
            <div style={fact}>{task.state} · local {task.localJobId}/{task.localAttemptId} · generation {task.generation}</div>
            <div style={fact}>remote {task.remoteTaskId ?? 'not assigned'} · locally verified {String(task.locallyVerified)}</div>
            <div style={{ display: 'flex', gap: 6, marginTop: 8, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="nav-btn"
                disabled={!task.remoteTaskId || workingTask !== null}
                title="Cancel remote task"
                onClick={() => { void controlTask(task.recordId, 'cancel') }}
              >{workingTask === `${task.recordId}:cancel` ? 'Cancelling…' : 'Cancel remote task'}</button>
              <button
                type="button"
                className="nav-btn"
                disabled={!task.remoteTaskId || workingTask !== null}
                title="Reconcile remote task"
                onClick={() => { void controlTask(task.recordId, 'reconcile') }}
              >{workingTask === `${task.recordId}:reconcile` ? 'Reconciling…' : 'Reconcile remote task'}</button>
            </div>
          </div>
        ))}</details>}
        {snapshot.a2a.quarantinedArtifacts > 0 && <div style={{ color: 'var(--orange)', fontSize: 11 }}>{snapshot.a2a.quarantinedArtifacts} quarantined artifacts need review</div>}
      </>}
    </div>
  )
}

// ── ChannelModal ──────────────────────────────────────────────

const CHANNEL_IDS_LIST = ['telegram', 'whatsapp', 'discord', 'slack', 'email']

const CHANNEL_CONFIG: Record<string, any> = {
  telegram: {
    title: '💬 Telegram',
    fields: [{ id: 'token', label: 'Bot Token', placeholder: 'Your Telegram bot token...', type: 'password' }],
    help: 'Create a bot via @BotFather on Telegram. Copy the token and paste it here.',
  },
  whatsapp: { title: '📱 WhatsApp', fields: [], help: '' },
  discord: {
    title: '🎮 Discord',
    fields: [
      { id: 'token', label: 'Bot Token', placeholder: 'Discord bot token...', type: 'password' },
      { id: 'channel', label: 'Channel ID', placeholder: 'Channel ID...', type: 'text' },
    ],
    help: 'Create a bot at discord.com/developers. Enable MESSAGE_CONTENT intent.',
  },
  slack: {
    title: '💼 Slack',
    fields: [{ id: 'token', label: 'Bot Token', placeholder: 'xoxb-...', type: 'password' }],
    help: 'Create a Slack app at api.slack.com. Add the bot token (xoxb-...) here.',
  },
  email: {
    title: '📧 Email',
    fields: [
      { id: 'token', label: 'SMTP Password / App Password', placeholder: 'App password...', type: 'password' },
      { id: 'channel', label: 'Email Address', placeholder: 'your@email.com', type: 'text' },
    ],
    help: 'Use a Gmail App Password (2FA required). Aiden sends and receives email only when you ask.',
  },
  memory: { title: '🧠 Memory', renderContent: () => <MemoryView />, fields: [], help: '' },
  skills: { title: '📚 Skills', renderContent: () => <SkillsManager />, fields: [], help: '' },
  mcp:    { title: '🔌 MCP Plugins', renderContent: () => <MCPView />, fields: [], help: '' },
}

function ChannelModal() {
  const { channelModal, setChannelModal, channelStatuses, setSettingsOpen, setSettingsTab } = useDevOS()
  const [token, setToken]   = useState('')
  const [extra, setExtra]   = useState('')
  const [saving, setSaving] = useState(false)
  const [saved,  setSaved]  = useState(false)

  useEffect(() => { setToken(''); setExtra(''); setSaving(false); setSaved(false) }, [channelModal])

  if (!channelModal) return null
  const config = CHANNEL_CONFIG[channelModal]
  if (!config) return null

  const saveChannel = async () => {
    setSaving(true)
    try {
      await fetch('/api/channels/connect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ channel: channelModal, token, extra }),
      })
      setSaved(true)
      setTimeout(() => { setChannelModal(null); setSaved(false) }, 1400)
    } catch {
      setSaving(false)
    }
  }

  const isChannel = CHANNEL_IDS_LIST.includes(channelModal)

  return (
    <>
      <div onClick={() => setChannelModal(null)} style={{
        position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.7)',
        zIndex: 300, backdropFilter: 'blur(4px)',
      }} />
      <div style={{
        position: 'fixed', top: '50%', left: '50%',
        transform: 'translate(-50%,-50%)',
        background: 'var(--bg2)', border: '1px solid var(--border2)',
        borderRadius: 12, padding: 24, width: 380,
        maxHeight: '80vh', overflowY: 'auto',
        zIndex: 301, animation: 'fadeInUp 0.2s ease-out',
      }}>
        {/* Header */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 20 }}>
          <span style={{ fontFamily: 'var(--mono)', fontSize: 14, color: 'var(--text)', fontWeight: 600 }}>
            {config.title}
          </span>
          <button onClick={() => setChannelModal(null)} style={{
            background: 'none', border: 'none', color: 'var(--muted)', cursor: 'pointer', fontSize: 18,
          }}>✕</button>
        </div>

        {/* Custom render content (memory, skills, mcp) */}
        {'renderContent' in config && config.renderContent
          ? config.renderContent()
          : (
            <>
              {/* Status badge for channels */}
              {isChannel && (
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 16, fontFamily: 'var(--mono)', fontSize: 11 }}>
                  <span style={{ width: 7, height: 7, borderRadius: '50%', background: channelStatuses[channelModal] ? 'var(--green)' : 'var(--muted)' }} />
                  <span style={{ color: 'var(--muted)' }}>{channelStatuses[channelModal] ? 'Connected' : 'Not connected'}</span>
                </div>
              )}

              {/* WhatsApp QR special case */}
              {channelModal === 'whatsapp' ? (
                <div style={{ textAlign: 'center', padding: '12px 0' }}>
                  <div style={{ fontSize: 40, marginBottom: 12 }}>📱</div>
                  <div style={{ fontFamily: 'var(--mono)', fontSize: 12, color: 'var(--muted2)', lineHeight: 1.8 }}>
                    WhatsApp connects via QR code.<br />
                    Open the Aiden terminal and<br />
                    scan the QR code that appears.
                  </div>
                  <div style={{ marginTop: 12, padding: '8px 12px', background: 'var(--bg)', border: '1px solid var(--border)', borderRadius: 6, fontFamily: 'var(--mono)', fontSize: 11, color: 'var(--muted)' }}>
                    {channelStatuses['whatsapp'] ? '● Connected' : '○ Scan QR to connect'}
                  </div>
                </div>
              ) : (
                <>
                  {/* Input fields */}
                  {config.fields?.map((field: any, i: number) => (
                    <div key={field.id} style={{ marginBottom: 12 }}>
                      <div style={{ fontSize: 10, color: 'var(--muted)', fontFamily: 'var(--mono)', marginBottom: 5, textTransform: 'uppercase', letterSpacing: '0.08em' }}>
                        {field.label}
                      </div>
                      <input
                        type={field.type || 'text'}
                        placeholder={field.placeholder}
                        onChange={e => i === 0 ? setToken(e.target.value) : setExtra(e.target.value)}
                        style={{
                          width: '100%', background: 'var(--bg)',
                          border: '1px solid var(--border2)', borderRadius: 6,
                          padding: '8px 12px', fontFamily: 'var(--mono)',
                          fontSize: 12, color: 'var(--text)', outline: 'none',
                        }}
                      />
                    </div>
                  ))}

                  {/* Help text */}
                  {config.help && (
                    <div style={{ fontSize: 10, color: 'var(--muted)', fontFamily: 'var(--mono)', lineHeight: 1.6, marginBottom: 16, padding: '8px 12px', background: 'var(--bg)', borderRadius: 6, border: '1px solid var(--border)' }}>
                      {config.help}
                    </div>
                  )}

                  {/* Save button */}
                  {config.fields?.length > 0 && (
                    <button onClick={saveChannel} disabled={saving || saved} style={{
                      width: '100%', padding: '10px',
                      background: saved ? 'rgba(34,197,94,0.15)' : 'var(--orange)',
                      border: saved ? '1px solid rgba(34,197,94,0.3)' : 'none',
                      borderRadius: 6, color: saved ? 'var(--green)' : '#000',
                      fontFamily: 'var(--mono)', fontSize: 12, fontWeight: 600,
                      cursor: saving ? 'not-allowed' : 'pointer',
                    }}>
                      {saved ? '✓ Saved!' : saving ? 'Saving...' : 'Save & Connect'}
                    </button>
                  )}
                </>
              )}

              {/* View Setup Guide link */}
              <div style={{ marginTop: 16, textAlign: 'center' }}>
                <button onClick={() => { setChannelModal(null); setSettingsTab('setup'); setSettingsOpen(true) }} style={{
                  background: 'none', border: 'none', color: 'var(--muted)',
                  fontFamily: 'var(--mono)', fontSize: 10, cursor: 'pointer',
                  textDecoration: 'underline',
                }}>View Setup Guide →</button>
              </div>
            </>
          )
        }
      </div>
    </>
  )
}

// ── DisclaimerBar ─────────────────────────────────────────────

function DisclaimerBar() {
  return (
    <div style={{
      height: 24, display: 'flex', alignItems: 'center',
      justifyContent: 'center', gap: 8, flexShrink: 0,
      background: 'var(--bg1)', borderTop: '1px solid var(--border)',
      fontFamily: 'var(--mono)', fontSize: 9, color: 'var(--muted)',
    }}>
      <span>Aiden is an AI and can make mistakes. Always verify important responses.</span>
      <span style={{ color: 'var(--border2)' }}>·</span>
      <span>
        Built by{' '}
        <a href="https://taracod.com" target="_blank" rel="noopener" style={{ color: 'var(--muted2)', textDecoration: 'none' }}>
          Shiva Deore
        </a>
        {' '}· TARACOD
      </span>
    </div>
  )
}

// ── UserProfileTab ────────────────────────────────────────────

function UserProfileTab() {
  const [content,  setContent]  = useState('')
  const [loading,  setLoading]  = useState(true)
  const [saving,   setSaving]   = useState(false)
  const [saved,    setSaved]    = useState(false)
  const [exists,   setExists]   = useState(false)

  useEffect(() => {
    fetch('/api/user-profile')
      .then(r => r.json())
      .then((d: { exists: boolean; content: string }) => {
        setExists(d.exists)
        setContent(d.content ?? '')
      })
      .catch(() => {})
      .finally(() => setLoading(false))
  }, [])

  async function save() {
    setSaving(true)
    setSaved(false)
    try {
      await fetch('/api/user-profile', {
        method:  'PUT',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ content }),
      })
      setSaved(true)
      setExists(true)
      setTimeout(() => setSaved(false), 2500)
    } catch {}
    setSaving(false)
  }

  if (loading) return <div style={{ color: 'var(--muted)', fontSize: 11, padding: '20px 0' }}>Loading profile…</div>

  return (
    <div>
      <div style={{ marginBottom: 14 }}>
        <div style={{ fontSize: 12, color: 'var(--text)', fontWeight: 600, marginBottom: 4 }}>
          {exists ? 'Edit Your Profile' : 'Create Your Profile'}
        </div>
        <div style={{ fontSize: 11, color: 'var(--muted2)', lineHeight: 1.6 }}>
          Aiden injects this into every conversation so it always knows who you are, your role, what to monitor, and how you like to communicate.
        </div>
      </div>

      <textarea
        value={content || "# User Profile\nName: \nRole: \nTimezone: \nLocation: \n\n# Preferences\nResponse style: Direct, concise, no fluff\nTechnical level: Expert\nAutonomy level: Assistant\n\n# Accounts & Tools\n- GitHub: \n- Primary browser: Chrome\n\n# Proactive Monitoring\n- Markets: \n- Email: \n- Folders to watch: \n- Repos to monitor: \n\n# Notes\n"}
        onChange={e => setContent(e.target.value)}
        spellCheck={false}
        style={{
          width: '100%', minHeight: 380,
          background: 'var(--bg2)', border: '1px solid var(--border)',
          borderRadius: 7, padding: '12px 14px',
          fontFamily: 'var(--mono)', fontSize: 11,
          color: 'var(--text)', lineHeight: 1.7,
          resize: 'vertical', outline: 'none',
          boxSizing: 'border-box',
        }}
      />

      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 10 }}>
        <button
          onClick={save}
          disabled={saving}
          style={{
            background: saving ? 'var(--bg3)' : 'var(--orange)',
            border: 'none', borderRadius: 6,
            padding: '8px 20px', fontSize: 11, fontWeight: 700,
            color: saving ? 'var(--muted)' : '#000',
            fontFamily: 'var(--mono)', cursor: saving ? 'default' : 'pointer',
            transition: 'all 0.15s',
          }}
        >
          {saving ? 'Saving…' : 'Save profile'}
        </button>
        {saved && (
          <span style={{ fontSize: 11, color: 'var(--green)' }}>✓ Saved — Aiden will use this from next message</span>
        )}
      </div>

      <div style={{ marginTop: 16, padding: '10px 12px', background: 'var(--bg2)', borderRadius: 6, border: '1px solid var(--border)' }}>
        <div style={{ fontSize: 10, color: 'var(--muted)', lineHeight: 1.6 }}>
          <strong style={{ color: 'var(--muted2)' }}>How it works:</strong> This markdown file is saved to{' '}
          <code style={{ background: 'var(--bg3)', padding: '1px 5px', borderRadius: 3 }}>workspace/USER.md</code>{' '}
          and prepended to Aiden&apos;s system prompt on every message. Edit freely — plain text or markdown both work.
        </div>
      </div>
    </div>
  )
}

// ── PluginsList ────────────────────────────────────────────────

interface PluginInfo {
  name:        string
  version:     string
  description: string
  author?:     string
  active:      boolean
}

function PluginsList() {
  const { capabilities } = useDevOS()
  const plugins = (capabilities?.plugins ?? []).map((plugin) => ({
    ...plugin,
    active: plugin.status === 'active' || plugin.status === 'loaded' || plugin.status === 'ready',
  }))
  const loading = capabilities === null

  if (loading) return <p style={settingsTextStyle}>Loading plugins...</p>

  return (
    <div>
      {plugins.length === 0 ? (
        <div style={{ ...settingsTextStyle, padding: '16px 0' }}>
          No plugins loaded. Drop a plugin folder into{' '}
          <code style={{ fontFamily: 'var(--mono)', fontSize: 11, color: 'var(--orange)' }}>
            workspace/plugins/
          </code>{' '}
          to get started.
        </div>
      ) : (
        plugins.map(p => (
          <div key={p.name} style={{
            background: 'var(--bg2)', border: '1px solid var(--border)',
            borderRadius: 8, padding: '12px 14px', marginBottom: 10,
            display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 10,
          }}>
            <div style={{ minWidth: 0 }}>
              <div style={{ fontFamily: 'var(--mono)', fontSize: 12, color: 'var(--text)', fontWeight: 600 }}>
                {p.name}
                <span style={{ color: 'var(--muted)', fontWeight: 400, marginLeft: 6 }}>
                  v{p.version}
                </span>
                {p.author && (
                  <span style={{ color: 'var(--muted2)', fontWeight: 400, marginLeft: 8, fontSize: 10 }}>
                    by {p.author}
                  </span>
                )}
              </div>
              <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 4, lineHeight: 1.4 }}>
                {p.description}
              </div>
            </div>
            <span style={{
              background:    p.active ? 'rgba(34,197,94,0.12)' : 'var(--bg3)',
              color:         p.active ? 'var(--green)'          : 'var(--muted)',
              fontSize:      9,
              fontFamily:    'var(--mono)',
              padding:       '2px 7px',
              borderRadius:  4,
              fontWeight:    700,
              letterSpacing: '0.05em',
              flexShrink:    0,
            }}>
              {p.active ? 'ACTIVE' : 'INACTIVE'}
            </span>
          </div>
        ))
      )}
      <p style={{ ...settingsTextStyle, marginTop: 16, fontSize: 10 }}>
        Managed by the Aiden runtime. Workbench shows the exact loaded inventory and does not mutate it.
      </p>
    </div>
  )
}

// ── UpdatesTab ────────────────────────────────────────────────

type UpdateState = 'idle' | 'checking' | 'uptodate' | 'available' | 'downloading' | 'ready' | 'error'

function UpdatesTab() {
  const { runtimeVersion } = useDevOS()
  const [updateState,   setUpdateState]   = useState<UpdateState>('idle')
  const [latestVersion, setLatestVersion] = useState('')
  const [releaseNotes,  setReleaseNotes]  = useState('')
  const [releaseDate,   setReleaseDate]   = useState('')
  const [progress,      setProgress]      = useState(0)
  const [speed,         setSpeed]         = useState(0)
  const [transferred,   setTransferred]   = useState(0)
  const [total,         setTotal]         = useState(0)
  const [errorMsg,      setErrorMsg]      = useState('')
  const [checkedAt,     setCheckedAt]     = useState('')
  const isElectron = typeof window !== 'undefined' && !!(window as any).aidenUpdater

  // ── Wire up Electron IPC listeners ─────────────────────────
  useEffect(() => {
    const u = (window as any).aidenUpdater
    if (!u) return

    u.onUpdateAvailable((data: any) => {
      setUpdateState('available')
      setLatestVersion(data.version || '')
      setReleaseNotes(typeof data.releaseNotes === 'string' ? data.releaseNotes : '')
      setReleaseDate(data.releaseDate ? new Date(data.releaseDate).toLocaleDateString() : '')
    })
    u.onUpdateNotAvailable(() => {
      setUpdateState('uptodate')
      setCheckedAt(new Date().toLocaleTimeString())
    })
    u.onUpdateProgress((data: any) => {
      setUpdateState('downloading')
      setProgress(data.percent ?? 0)
      setSpeed(data.speed ?? 0)
      setTransferred(data.transferred ?? 0)
      setTotal(data.total ?? 0)
    })
    u.onUpdateDownloaded((data: any) => {
      setUpdateState('ready')
      setLatestVersion(data.version || latestVersion)
    })
    u.onUpdateError((data: any) => {
      setUpdateState('error')
      setErrorMsg(data.message || 'Unknown error')
    })
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  const handleCheck = () => {
    setUpdateState('checking')
    if (isElectron) {
      ;(window as any).aidenUpdater.checkUpdate()
    } else {
      setUpdateState('error')
      setErrorMsg('Update checks are not exposed by this Workbench runtime. Use the Aiden updater from the terminal.')
    }
  }

  const handleDownload = () => {
    if (isElectron) {
      ;(window as any).aidenUpdater.downloadUpdate()
      setUpdateState('downloading')
    } else {
      // Browser fallback — open GitHub release
      window.open('https://github.com/taracodlabs/aiden-releases/releases/latest', '_blank')
    }
  }

  const handleInstall = () => {
    if (isElectron) {
      ;(window as any).aidenUpdater.installUpdate()
    }
  }

  // ── Helpers ─────────────────────────────────────────────────
  const fmtBytes = (b: number) => b > 1e6 ? `${(b / 1e6).toFixed(1)} MB` : `${Math.round(b / 1024)} KB`
  const fmtSpeed = (b: number) => b > 1e6 ? `${(b / 1e6).toFixed(1)} MB/s` : `${Math.round(b / 1024)} KB/s`

  const mono12 = { fontFamily: 'var(--mono)', fontSize: 12 } as const
  const mono10 = { fontFamily: 'var(--mono)', fontSize: 10 } as const

  return (
    <div>
      <SettingsSection title="Software Updates">
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>

          {/* Current version pill */}
          <div style={{
            display: 'flex', alignItems: 'center', gap: 10,
            padding: '10px 14px', background: 'var(--bg2)',
            borderRadius: 8, border: '1px solid var(--border)',
          }}>
            <span style={{ fontSize: 18 }}>🤖</span>
            <div>
              <div style={{ ...mono12, color: 'var(--text)', fontWeight: 600 }}>Aiden v{runtimeVersion}</div>
              <div style={{ ...mono10, color: 'var(--muted)', marginTop: 2 }}>
                Installed build{!isElectron ? ' · Workbench mode' : ''}
              </div>
            </div>
          </div>

          {/* ── IDLE / UP-TO-DATE ── */}
          {(updateState === 'idle' || updateState === 'uptodate') && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {updateState === 'uptodate' && (
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, ...mono12, color: '#4ade80' }}>
                  ✓ Aiden v{runtimeVersion} — You&apos;re on the latest version
                  {checkedAt && <span style={{ ...mono10, color: 'var(--muted)' }}>· checked {checkedAt}</span>}
                </div>
              )}
              <button onClick={handleCheck} style={{
                padding: '8px 18px', borderRadius: 6, cursor: 'pointer',
                background: 'var(--orange)', border: 'none', color: '#000',
                ...mono12, fontWeight: 600, alignSelf: 'flex-start',
              }}>
                {updateState === 'uptodate' ? 'Check Again' : 'Check for Updates'}
              </button>
            </div>
          )}

          {/* ── CHECKING ── */}
          {updateState === 'checking' && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, ...mono12, color: 'var(--muted)' }}>
              <span style={{ animation: 'spin 1s linear infinite', display: 'inline-block' }}>⟳</span>
              Checking for updates…
            </div>
          )}

          {/* ── UPDATE AVAILABLE ── */}
          {updateState === 'available' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div style={{
                display: 'flex', alignItems: 'center', gap: 10,
                padding: '10px 14px', background: 'rgba(251,146,60,0.08)',
                borderRadius: 8, border: '1px solid rgba(251,146,60,0.3)',
              }}>
                <span style={{ fontSize: 18 }}>⬆</span>
                <div style={{ flex: 1 }}>
                  <div style={{ ...mono12, color: 'var(--orange)', fontWeight: 600 }}>
                    Aiden v{latestVersion} is available!
                  </div>
                  <div style={{ ...mono10, color: 'var(--muted)', marginTop: 2 }}>
                    Current: v{runtimeVersion}{releaseDate ? ` · Released ${releaseDate}` : ''}
                  </div>
                </div>
                <button onClick={handleDownload} style={{
                  padding: '7px 18px', borderRadius: 6, cursor: 'pointer',
                  background: 'var(--orange)', border: 'none', color: '#000',
                  ...mono12, fontWeight: 700, flexShrink: 0,
                }}>
                  Download Update
                </button>
              </div>
              {releaseNotes && (
                <div style={{
                  padding: '10px 14px', background: 'var(--bg2)',
                  borderRadius: 8, border: '1px solid var(--border)',
                  ...mono10, color: 'var(--muted2)',
                  whiteSpace: 'pre-wrap', lineHeight: 1.6, maxHeight: 200, overflowY: 'auto',
                }}>
                  <div style={{ color: 'var(--muted)', marginBottom: 6 }}>Release notes:</div>
                  {releaseNotes}
                </div>
              )}
            </div>
          )}

          {/* ── DOWNLOADING ── */}
          {updateState === 'downloading' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div style={{ ...mono12, color: 'var(--text)' }}>
                Downloading v{latestVersion || 'update'}…
              </div>
              {/* Progress bar */}
              <div style={{
                width: '100%', height: 8, background: 'var(--bg3)',
                borderRadius: 4, overflow: 'hidden',
              }}>
                <div style={{
                  height: '100%', width: `${progress}%`,
                  background: 'var(--orange)',
                  borderRadius: 4,
                  transition: 'width 0.3s ease',
                }} />
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, ...mono10, color: 'var(--muted)' }}>
                <span style={{ fontWeight: 600, color: 'var(--text)' }}>{progress}%</span>
                {total > 0 && <span>{fmtBytes(transferred)} / {fmtBytes(total)}</span>}
                {speed > 0 && <span>{fmtSpeed(speed)}</span>}
              </div>
            </div>
          )}

          {/* ── READY TO INSTALL ── */}
          {updateState === 'ready' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div style={{
                padding: '10px 14px', background: 'rgba(74,222,128,0.08)',
                borderRadius: 8, border: '1px solid rgba(74,222,128,0.25)',
                ...mono12, color: '#4ade80',
              }}>
                ✓ v{latestVersion} downloaded and ready!
                <div style={{ ...mono10, color: 'var(--muted)', marginTop: 4 }}>
                  Aiden will restart automatically to apply the update.
                </div>
              </div>
              <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
                <button onClick={handleInstall} style={{
                  padding: '8px 20px', borderRadius: 6, cursor: 'pointer',
                  background: '#4ade80', border: 'none', color: '#000',
                  ...mono12, fontWeight: 700,
                }}>
                  Install &amp; Restart
                </button>
                <span style={{ ...mono10, color: 'var(--muted)', cursor: 'pointer' }}
                  onClick={() => setUpdateState('idle')}>
                  Later
                </span>
              </div>
            </div>
          )}

          {/* ── ERROR ── */}
          {updateState === 'error' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div style={{ ...mono12, color: '#ef4444' }}>
                Update check failed. {errorMsg && <span style={{ ...mono10, color: 'var(--muted)' }}>{errorMsg}</span>}
              </div>
              <button onClick={handleCheck} style={{
                padding: '7px 16px', borderRadius: 6, cursor: 'pointer',
                background: 'var(--bg3)', border: '1px solid var(--border)', color: 'var(--text)',
                ...mono12, alignSelf: 'flex-start',
              }}>
                Retry
              </button>
            </div>
          )}

        </div>
      </SettingsSection>
    </div>
  )
}

// ── UsageDashboard ────────────────────────────────────────────

interface UsageData {
  today:      { cost: number; userCost: number; systemCost: number; byProvider: Record<string, number>; currency: string; budget: number }
  dailyHistory: Array<{ date: string; totalUSD: number; systemUSD: number; userUSD: number; totalTokens: number; calls: number }>
  toolStats:    Array<{ tool: string; calls: number; totalDuration: number; failures: number }>
  providerStats: Array<{ provider: string; calls: number; totalCost: number; inputTokens: number; outputTokens: number }>
  totalExecutions: number
}

function UsageDashboard() {
  const [usage, setUsage]   = useState<UsageData | null>(null)
  const [error, setError]   = useState(false)

  useEffect(() => {
    fetch('/api/usage')
      .then(r => r.ok ? r.json() : Promise.reject())
      .then((d: UsageData) => setUsage(d))
      .catch(() => setError(true))
  }, [])

  const card = (label: string, value: string, sub?: string) => (
    <div style={{
      background: 'var(--bg2)', border: '1px solid var(--border)', borderRadius: 8,
      padding: '14px 16px', flex: '1 1 120px', minWidth: 100,
    }}>
      <div style={{ fontSize: 11, color: 'var(--muted2)', fontFamily: 'var(--mono)', marginBottom: 6, textTransform: 'uppercase' }}>{label}</div>
      <div style={{ fontSize: 22, fontWeight: 700, color: 'var(--orange)', fontFamily: 'var(--mono)' }}>{value}</div>
      {sub && <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 4 }}>{sub}</div>}
    </div>
  )

  const th: CSSProperties = { textAlign: 'left', color: 'var(--muted2)', padding: '7px 10px', fontSize: 11, fontFamily: 'var(--mono)', borderBottom: '1px solid var(--border)', fontWeight: 600 }
  const td: CSSProperties = { padding: '5px 10px', fontSize: 12, fontFamily: 'var(--mono)', color: 'var(--text)', borderBottom: '1px solid var(--bg2)' }

  if (error) return <p style={settingsTextStyle}>Could not load usage data.</p>
  if (!usage) return <p style={settingsTextStyle}>Loading...</p>

  const budgetPct = usage.today.budget > 0 ? Math.min(100, (usage.today.userCost / usage.today.budget) * 100) : 0
  const totalTokens7d = usage.dailyHistory.reduce((s, d) => s + d.totalTokens, 0)
  const totalCalls7d  = usage.dailyHistory.reduce((s, d) => s + d.calls, 0)

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>

      {/* ── Top stat cards ── */}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
        {card('Today (user)', `$${usage.today.userCost.toFixed(4)}`, `of $${usage.today.budget.toFixed(2)} budget`)}
        {card('Total Tasks', String(usage.totalExecutions), 'all time')}
        {card('Tokens (7d)', totalTokens7d > 1_000_000 ? `${(totalTokens7d / 1_000_000).toFixed(1)}M` : `${(totalTokens7d / 1000).toFixed(0)}K`, `${totalCalls7d} calls`)}
        {card('Today (system)', `$${usage.today.systemCost.toFixed(4)}`, 'background ops')}
      </div>

      {/* ── Budget bar ── */}
      <div>
        <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 5 }}>
          <span style={{ fontSize: 11, color: 'var(--muted2)', fontFamily: 'var(--mono)' }}>DAILY BUDGET</span>
          <span style={{ fontSize: 11, color: 'var(--muted)', fontFamily: 'var(--mono)' }}>${usage.today.userCost.toFixed(4)} / ${usage.today.budget.toFixed(2)}</span>
        </div>
        <div style={{ height: 6, background: 'var(--bg2)', borderRadius: 3, overflow: 'hidden' }}>
          <div style={{ height: '100%', width: `${budgetPct}%`, background: budgetPct > 80 ? '#ef4444' : 'var(--orange)', borderRadius: 3, transition: 'width 0.3s' }} />
        </div>
      </div>

      {/* ── 7-day history ── */}
      {usage.dailyHistory.length > 0 && (
        <div>
          <div style={{ fontSize: 11, color: 'var(--muted2)', fontFamily: 'var(--mono)', marginBottom: 8, textTransform: 'uppercase' }}>7-Day History</div>
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead><tr>
              <th style={th}>Date</th>
              <th style={{ ...th, textAlign: 'right' }}>Cost</th>
              <th style={{ ...th, textAlign: 'right' }}>Tokens</th>
              <th style={{ ...th, textAlign: 'right' }}>Calls</th>
            </tr></thead>
            <tbody>
              {[...usage.dailyHistory].reverse().map(d => (
                <tr key={d.date}>
                  <td style={td}>{d.date}</td>
                  <td style={{ ...td, textAlign: 'right', color: d.totalUSD > 0 ? 'var(--orange)' : 'var(--muted)' }}>${d.totalUSD.toFixed(4)}</td>
                  <td style={{ ...td, textAlign: 'right' }}>{d.totalTokens > 1000 ? `${(d.totalTokens / 1000).toFixed(0)}K` : d.totalTokens}</td>
                  <td style={{ ...td, textAlign: 'right' }}>{d.calls}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* ── Provider stats ── */}
      {usage.providerStats.length > 0 && (
        <div>
          <div style={{ fontSize: 11, color: 'var(--muted2)', fontFamily: 'var(--mono)', marginBottom: 8, textTransform: 'uppercase' }}>By Provider (7d)</div>
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead><tr>
              <th style={th}>Provider</th>
              <th style={{ ...th, textAlign: 'right' }}>Calls</th>
              <th style={{ ...th, textAlign: 'right' }}>Tokens In</th>
              <th style={{ ...th, textAlign: 'right' }}>Tokens Out</th>
              <th style={{ ...th, textAlign: 'right' }}>Cost</th>
            </tr></thead>
            <tbody>
              {usage.providerStats.map(p => (
                <tr key={p.provider}>
                  <td style={td}>{p.provider}</td>
                  <td style={{ ...td, textAlign: 'right' }}>{p.calls}</td>
                  <td style={{ ...td, textAlign: 'right' }}>{p.inputTokens > 1000 ? `${(p.inputTokens / 1000).toFixed(0)}K` : p.inputTokens}</td>
                  <td style={{ ...td, textAlign: 'right' }}>{p.outputTokens > 1000 ? `${(p.outputTokens / 1000).toFixed(0)}K` : p.outputTokens}</td>
                  <td style={{ ...td, textAlign: 'right', color: p.totalCost > 0 ? 'var(--orange)' : 'var(--muted)' }}>${p.totalCost.toFixed(4)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* ── Tool stats ── */}
      {usage.toolStats.length > 0 && (
        <div>
          <div style={{ fontSize: 11, color: 'var(--muted2)', fontFamily: 'var(--mono)', marginBottom: 8, textTransform: 'uppercase' }}>Tool Usage</div>
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead><tr>
              <th style={th}>Tool</th>
              <th style={{ ...th, textAlign: 'right' }}>Calls</th>
              <th style={{ ...th, textAlign: 'right' }}>Avg ms</th>
              <th style={{ ...th, textAlign: 'right' }}>Failures</th>
            </tr></thead>
            <tbody>
              {usage.toolStats.slice(0, 15).map(t => (
                <tr key={t.tool}>
                  <td style={td}>{t.tool}</td>
                  <td style={{ ...td, textAlign: 'right' }}>{t.calls}</td>
                  <td style={{ ...td, textAlign: 'right' }}>{t.calls > 0 ? Math.round(t.totalDuration / t.calls) : 0}</td>
                  <td style={{ ...td, textAlign: 'right', color: t.failures > 0 ? '#ef4444' : 'var(--muted)' }}>{t.failures}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {usage.toolStats.length === 0 && usage.providerStats.length === 0 && (
        <p style={settingsTextStyle}>No usage data yet — start chatting with Aiden to see stats here.</p>
      )}
    </div>
  )
}

// ── TelegramSettingsTab ───────────────────────────────────────

function TelegramSettingsTab() {
  const [enabled,        setEnabled]        = useState(false)
  const [botToken,       setBotToken]       = useState('')
  const [allowedChatIds, setAllowedChatIds] = useState('')
  const [saving,         setSaving]         = useState(false)
  const [saved,          setSaved]          = useState(false)
  const [loaded,         setLoaded]         = useState(false)

  useEffect(() => {
    fetch('/api/telegram/config')
      .then(r => r.ok ? r.json() : null)
      .then((data: any) => {
        if (!data) return
        setEnabled(!!data.enabled)
        setBotToken(data.botToken || '')
        setAllowedChatIds(Array.isArray(data.allowedChatIds) ? data.allowedChatIds.join(', ') : '')
        setLoaded(true)
      })
      .catch(() => setLoaded(true))
  }, [])

  const save = async () => {
    setSaving(true)
    try {
      await fetch('/api/telegram/config', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({
          enabled,
          botToken,
          allowedChatIds: allowedChatIds.split(',').map((s: string) => s.trim()).filter(Boolean),
          pollingInterval: 1000,
        }),
      })
      setSaved(true)
      setTimeout(() => setSaved(false), 2000)
    } catch {}
    setSaving(false)
  }

  if (!loaded) return <p style={settingsTextStyle}>Loading...</p>

  return (
    <div>
      <SettingsSection title="Telegram Bot">
        <p style={{ ...settingsTextStyle, marginBottom: 14 }}>
          Connect Aiden to Telegram so you can chat from your phone.
          Create a bot via <b>@BotFather</b>, copy the token, and paste it below.
        </p>

        {/* Enable toggle */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 16 }}>
          <button
            onClick={() => setEnabled(v => !v)}
            style={{
              width: 40, height: 22, borderRadius: 11,
              background: enabled ? 'var(--orange)' : 'var(--bg3)',
              border: 'none', cursor: 'pointer', position: 'relative',
              transition: 'background 0.2s', flexShrink: 0,
            }}
          >
            <span style={{
              position: 'absolute', top: 3,
              left: enabled ? 21 : 3,
              width: 16, height: 16, borderRadius: '50%',
              background: '#fff', transition: 'left 0.2s',
            }} />
          </button>
          <span style={{ fontSize: 13, color: 'var(--text)', fontFamily: 'var(--mono)' }}>
            {enabled ? 'Enabled' : 'Disabled'}
          </span>
        </div>

        {/* Bot token */}
        <div style={{ marginBottom: 12 }}>
          <label style={{ display: 'block', fontSize: 11, color: 'var(--muted2)', fontFamily: 'var(--mono)', marginBottom: 4 }}>
            Bot Token (from @BotFather)
          </label>
          <input
            type="password"
            value={botToken}
            onChange={e => setBotToken(e.target.value)}
            placeholder="123456:ABC-DEF..."
            style={{
              width: '100%', padding: '7px 10px', borderRadius: 5,
              background: 'var(--bg2)', border: '1px solid var(--border)',
              color: 'var(--text)', fontFamily: 'var(--mono)', fontSize: 12,
              boxSizing: 'border-box',
            }}
          />
        </div>

        {/* Allowed Chat IDs */}
        <div style={{ marginBottom: 16 }}>
          <label style={{ display: 'block', fontSize: 11, color: 'var(--muted2)', fontFamily: 'var(--mono)', marginBottom: 4 }}>
            Allowed Chat IDs <span style={{ opacity: 0.6 }}>(comma-separated, leave empty to allow all)</span>
          </label>
          <input
            type="text"
            value={allowedChatIds}
            onChange={e => setAllowedChatIds(e.target.value)}
            placeholder="123456789, 987654321"
            style={{
              width: '100%', padding: '7px 10px', borderRadius: 5,
              background: 'var(--bg2)', border: '1px solid var(--border)',
              color: 'var(--text)', fontFamily: 'var(--mono)', fontSize: 12,
              boxSizing: 'border-box',
            }}
          />
          <p style={{ ...settingsTextStyle, marginTop: 6, fontSize: 11 }}>
            Send <code style={{ background: 'var(--bg3)', padding: '1px 4px', borderRadius: 3 }}>/start</code> to your bot to get your chat ID.
          </p>
        </div>

        <button
          onClick={save}
          disabled={saving}
          style={{
            padding: '7px 18px', borderRadius: 5, border: 'none',
            background: saved ? '#22c55e' : 'var(--orange)',
            color: '#fff', fontFamily: 'var(--mono)', fontSize: 12,
            cursor: saving ? 'not-allowed' : 'pointer', opacity: saving ? 0.7 : 1,
          }}
        >
          {saved ? '✓ Saved' : saving ? 'Saving...' : 'Save Telegram Settings'}
        </button>
      </SettingsSection>

      <SettingsSection title="Google Calendar">
        <p style={{ ...settingsTextStyle, marginBottom: 10 }}>
          Go to <b>Google Calendar → Settings → your calendar → "Secret address in iCal format"</b>. Paste the URL below.
        </p>
        <CalendarGmailSettings />
      </SettingsSection>

      <SettingsSection title="Other Channels">
        {['WhatsApp', 'Discord', 'Slack'].map(ch => (
          <p key={ch} style={{ ...settingsTextStyle, marginBottom: 8 }}>
            <b>{ch}</b> — configure this connection in Aiden Settings.
          </p>
        ))}
      </SettingsSection>

      <SettingsSection title="Gateway Status">
        <GatewayStatus />
      </SettingsSection>
    </div>
  )
}

// ── GatewayStatus — live channel connection list ──────────────

function GatewayStatus() {
  const [channels, setChannels] = useState<Array<{ channel: string; active: boolean }>>([])

  useEffect(() => {
    fetch('/api/gateway/status')
      .then(r => r.json())
      .then(setChannels)
      .catch(() => {})
  }, [])

  return (
    <div className="gateway-channel-list">
      {channels.map(ch => (
        <div key={ch.channel} className="channel-status">
          <span className={`status-dot ${ch.active ? 'active' : 'inactive'}`} />
          <span className="channel-name">{ch.channel}</span>
          <span className="channel-state">
            {ch.active ? 'Connected' : 'Not configured'}
          </span>
        </div>
      ))}
    </div>
  )
}

// ── CalendarGmailSettings — inline form inside Channels tab ───

function CalendarGmailSettings() {
  const [icalUrl,       setIcalUrl]       = useState('')
  const [gmailEmail,    setGmailEmail]    = useState('')
  const [gmailPassword, setGmailPassword] = useState('')
  const [saving,        setSaving]        = useState(false)
  const [saved,         setSaved]         = useState(false)

  useEffect(() => {
    fetch('/api/calendar-gmail/config')
      .then(r => r.ok ? r.json() : null)
      .then((data: any) => {
        if (!data) return
        setIcalUrl(data.icalUrl || '')
        setGmailEmail(data.gmailEmail || '')
        setGmailPassword(data.gmailPassword || '')
      })
      .catch(() => {})
  }, [])

  const save = async () => {
    setSaving(true)
    try {
      await fetch('/api/calendar-gmail/config', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ icalUrl, gmailEmail, gmailPassword }),
      })
      setSaved(true)
      setTimeout(() => setSaved(false), 2000)
    } catch {}
    setSaving(false)
  }

  const inputStyle: React.CSSProperties = {
    width: '100%', padding: '8px 10px', borderRadius: 6,
    background: 'var(--bg)', border: '1px solid var(--border)',
    color: 'var(--text)', fontFamily: 'var(--mono)', fontSize: 12,
    marginBottom: 8, boxSizing: 'border-box',
  }

  return (
    <div>
      {/* Calendar iCal URL */}
      <div style={{ marginBottom: 16 }}>
        <div style={{ fontSize: 11, color: 'var(--muted2)', fontFamily: 'var(--mono)', marginBottom: 5 }}>
          iCal URL
        </div>
        <input
          type="text"
          placeholder="https://calendar.google.com/calendar/ical/…"
          value={icalUrl}
          onChange={e => setIcalUrl(e.target.value)}
          style={inputStyle}
        />
      </div>

      {/* Gmail */}
      <div style={{ borderTop: '1px solid var(--border)', paddingTop: 14, marginBottom: 16 }}>
        <div style={{ fontSize: 12, color: 'var(--text)', fontFamily: 'var(--mono)', marginBottom: 6, fontWeight: 600 }}>
          Gmail (App Password)
        </div>
        <p style={{ ...settingsTextStyle, marginBottom: 8 }}>
          Go to <b>Google Account → Security → App Passwords → Generate for "Aiden"</b>. Paste the 16-character password below.
        </p>
        <input
          type="email"
          placeholder="you@gmail.com"
          value={gmailEmail}
          onChange={e => setGmailEmail(e.target.value)}
          style={inputStyle}
        />
        <input
          type="password"
          placeholder="App Password (16 chars)"
          value={gmailPassword}
          onChange={e => setGmailPassword(e.target.value)}
          style={inputStyle}
        />
      </div>

      <button
        onClick={save}
        disabled={saving}
        style={{
          padding: '8px 18px', borderRadius: 6, border: 'none',
          background: saved ? 'var(--green)' : 'var(--orange)',
          color: '#fff', fontFamily: 'var(--mono)', fontSize: 12,
          cursor: saving ? 'not-allowed' : 'pointer', opacity: saving ? 0.7 : 1,
        }}
      >
        {saved ? '✓ Saved' : saving ? 'Saving…' : 'Save'}
      </button>
    </div>
  )
}

// ── DebugPanel ────────────────────────────────────────────────

function DebugPanel() {
  const [logs,    setLogs]    = useState<any[]>([])
  const [health,  setHealth]  = useState<any>(null)
  const [models,  setModels]  = useState<any>(null)
  const [loading, setLoading] = useState(true)
  const [filter,  setFilter]  = useState<'all'|'info'|'warn'|'error'|'debug'>('all')
  const logsEndRef = useRef<HTMLDivElement>(null)

  const reload = async () => {
    try {
      const [logsRes, healthRes, modelsRes] = await Promise.all([
        fetch('/api/debug/logs?n=200').then(r => r.json()).catch(() => ({ logs: [] })),
        fetch('/api/debug/health').then(r => r.json()).catch(() => null),
        fetch('/api/debug/models').then(r => r.json()).catch(() => null),
      ])
      setLogs(logsRes.logs || [])
      setHealth(healthRes)
      setModels(modelsRes)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => { reload() }, [])

  useEffect(() => {
    const id = setInterval(reload, 3000)
    return () => clearInterval(id)
  }, [])

  useEffect(() => {
    logsEndRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [logs])

  const clearLogs = async () => {
    await fetch('/api/debug/logs/clear', { method: 'POST' }).catch(() => {})
    setLogs([])
  }

  const filteredLogs = filter === 'all' ? logs : logs.filter((l: any) => l.level === filter)

  const levelColor: Record<string, string> = {
    info:  'var(--text)',
    warn:  '#f59e0b',
    error: 'var(--red)',
    debug: 'var(--muted2)',
  }

  const levelBg: Record<string, string> = {
    info:  'transparent',
    warn:  'rgba(245,158,11,0.06)',
    error: 'rgba(239,68,68,0.06)',
    debug: 'transparent',
  }

  return (
    <div>
      {/* Health row */}
      {health && (
        <div className="debug-health-grid">
          {[
            { label: 'Uptime',     value: `${Math.floor(health.uptime / 60)}m ${health.uptime % 60}s` },
            { label: 'Memory',     value: `${health.memoryMB} MB` },
            { label: 'Heap',       value: `${health.heapUsedMB}/${health.heapTotalMB} MB` },
            { label: 'Node',       value: health.nodeVersion },
            { label: 'Logs',       value: String(health.logBufferSize) },
            { label: 'Model',      value: health.activeModel },
          ].map(item => (
            <div key={item.label} className="debug-health-card">
              <div className="debug-health-label">{item.label}</div>
              <div className="debug-health-value">{item.value}</div>
            </div>
          ))}
        </div>
      )}

      {/* Providers */}
      {models && (
        <SettingsSection title="Providers">
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            {(models.providers || []).map((p: any) => (
              <div key={p.name} style={{
                display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                padding: '6px 10px', background: 'var(--bg2)', borderRadius: 5,
              }}>
                <span style={{ fontFamily: 'var(--mono)', fontSize: 11, color: 'var(--text)' }}>
                  {p.name}
                </span>
                <span style={{ fontFamily: 'var(--mono)', fontSize: 10, color: p.active ? 'var(--green)' : 'var(--muted)' }}>
                  {p.active ? `✓ ${p.model}` : '✗ not configured'}
                </span>
              </div>
            ))}
          </div>
        </SettingsSection>
      )}

      {/* Log viewer */}
      <SettingsSection title="Live Logs">
        {/* Toolbar */}
        <div style={{ display: 'flex', gap: 6, marginBottom: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          {(['all','info','warn','error','debug'] as const).map(lvl => (
            <button key={lvl} onClick={() => setFilter(lvl)} style={{
              padding: '3px 9px', borderRadius: 4, border: 'none', cursor: 'pointer',
              fontFamily: 'var(--mono)', fontSize: 10,
              background: filter === lvl ? 'var(--orange)' : 'var(--bg2)',
              color:      filter === lvl ? '#fff' : 'var(--muted2)',
            }}>{lvl}</button>
          ))}
          <button onClick={() => reload()} style={{
            marginLeft: 'auto', padding: '3px 9px', borderRadius: 4, border: '1px solid var(--border)',
            background: 'transparent', color: 'var(--muted2)', fontFamily: 'var(--mono)',
            fontSize: 10, cursor: 'pointer',
          }}>↻ Refresh</button>
          <button onClick={clearLogs} style={{
            padding: '3px 9px', borderRadius: 4, border: '1px solid rgba(239,68,68,0.3)',
            background: 'transparent', color: 'var(--red)', fontFamily: 'var(--mono)',
            fontSize: 10, cursor: 'pointer',
          }}>Clear</button>
        </div>

        {/* Log list */}
        <div className="debug-log-container">
          {loading && <div style={{ color: 'var(--muted)', fontFamily: 'var(--mono)', fontSize: 11 }}>Loading…</div>}
          {!loading && filteredLogs.length === 0 && (
            <div style={{ color: 'var(--muted)', fontFamily: 'var(--mono)', fontSize: 11 }}>No log entries.</div>
          )}
          {filteredLogs.map((entry: any, i: number) => (
            <div key={i} className="debug-log-row" style={{ background: levelBg[entry.level] || 'transparent' }}>
              <span className="debug-log-time">{entry.timestamp?.slice(11, 19) || ''}</span>
              <span className="debug-log-level" style={{ color: levelColor[entry.level] || 'var(--text)' }}>
                {(entry.level || 'info').toUpperCase().padEnd(5)}
              </span>
              <span className="debug-log-source">[{entry.source || 'System'}]</span>
              <span className="debug-log-msg">{entry.message}</span>
            </div>
          ))}
          <div ref={logsEndRef} />
        </div>
      </SettingsSection>
    </div>
  )
}

// ── SecurityScan ─────────────────────────────────────────────

function SecurityScan() {
  const [result,  setResult]  = useState<any>(null)
  const [loading, setLoading] = useState(false)
  const [error,   setError]   = useState<string | null>(null)

  const runScan = async () => {
    setLoading(true)
    setError(null)
    try {
      const res = await fetch('/api/security/scan')
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      setResult(await res.json())
    } catch (e: any) {
      setError(e.message)
    } finally {
      setLoading(false)
    }
  }

  const riskClass = (score: number) =>
    score >= 50 ? 'risk-high' : score >= 20 ? 'risk-medium' : 'risk-low'

  const severityColor: Record<string, string> = {
    critical: '#ef4444',
    high:     '#f97316',
    medium:   '#eab308',
    low:      '#3b82f6',
    info:     '#6b7280',
  }

  return (
    <SettingsSection title="AgentShield — Security Scanner">
      <p style={{ fontSize: 12, color: 'var(--muted3)', marginBottom: 14, lineHeight: 1.6 }}>
        Scans skill files, config, and identity documents for injection patterns, exposed secrets, and obfuscated payloads.
      </p>

      <button onClick={runScan} disabled={loading} style={{
        background: loading ? 'var(--bg3)' : 'var(--orange)',
        color: '#fff', border: 'none', borderRadius: 6,
        padding: '7px 16px', fontSize: 12, fontWeight: 600,
        cursor: loading ? 'not-allowed' : 'pointer', marginBottom: 16,
        fontFamily: 'var(--mono)',
      }}>
        {loading ? '⏳ Scanning…' : '🛡️ Run Scan'}
      </button>

      {error && (
        <div style={{ color: 'var(--red)', fontSize: 12, marginBottom: 12 }}>⚠️ {error}</div>
      )}

      {result && (
        <div className="security-scan">
          {/* Risk score */}
          <div className={`risk-score ${riskClass(result.riskScore)}`}>
            <span style={{ fontSize: 24, fontWeight: 700 }}>{result.riskScore}</span>
            <span style={{ fontSize: 11, opacity: 0.8 }}>/100 risk score</span>
            <span style={{ fontSize: 11, marginLeft: 'auto', opacity: 0.7 }}>
              {result.scanned.skills} skills · {result.scanned.configs} configs · {result.duration}ms
            </span>
          </div>

          {/* Findings */}
          {result.findings.length === 0 ? (
            <div style={{ color: 'var(--green)', fontSize: 13, padding: '10px 0' }}>✅ No issues found</div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 12 }}>
              {result.findings.map((f: any, i: number) => (
                <div key={i} className={`finding finding-${f.severity}`}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
                    <span className="finding-severity" style={{ background: severityColor[f.severity] }}>
                      {f.severity.toUpperCase()}
                    </span>
                    <span className="finding-file">{f.file}</span>
                  </div>
                  <div className="finding-desc">{f.description}</div>
                  <div className="finding-rec">→ {f.recommendation}</div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </SettingsSection>
  )
}

// ── IdeIntegration ───────────────────────────────────────────

function IdeIntegration() {
  const codeStyle: React.CSSProperties = {
    display: 'block', background: 'var(--bg)', border: '1px solid var(--border)',
    borderRadius: 6, padding: '10px 12px', fontFamily: 'var(--mono)', fontSize: 11,
    color: 'var(--text2)', whiteSpace: 'pre', overflowX: 'auto', marginBottom: 16,
  }
  const h4Style: React.CSSProperties = {
    fontSize: 12, fontWeight: 600, color: 'var(--text)', marginBottom: 6, marginTop: 14,
  }

  return (
    <SettingsSection title="IDE Integration — ACP">
      <p style={{ fontSize: 12, color: 'var(--muted3)', marginBottom: 14, lineHeight: 1.6 }}>
        Aiden exposes an OpenAI-compatible API at <code style={{ fontFamily: 'var(--mono)', color: 'var(--orange)' }}>/v1</code>.
        Point any OpenAI-compatible editor at that base URL and Aiden handles completions — with full memory and tools.
      </p>

      <h4 style={h4Style}>VS Code — Continue.dev</h4>
      <code style={codeStyle}>{`// ~/.continue/config.json
{
  "models": [{
    "title": "Aiden",
    "provider": "openai",
    "model": "aiden",
    "apiBase": "/v1",
    "apiKey": "not-needed"
  }]
}`}</code>

      <h4 style={h4Style}>Cursor</h4>
      <code style={codeStyle}>{`Settings → Models → OpenAI API Base
  /v1

API Key : any-value
Model   : aiden`}</code>

      <h4 style={h4Style}>JetBrains — AI Assistant / Grazie</h4>
      <code style={codeStyle}>{`Settings → Tools → AI Assistant → Custom OpenAI endpoint
  URL   : /v1/chat/completions
  Key   : not-needed
  Model : aiden`}</code>

      <h4 style={h4Style}>Any OpenAI client</h4>
      <code style={codeStyle}>{`from openai import OpenAI

client = OpenAI(
    base_url="/v1",
    api_key="not-needed",
)
response = client.chat.completions.create(
    model="aiden",
    messages=[{"role": "user", "content": "Hello"}]
)`}</code>

      <div style={{
        marginTop: 16, padding: '10px 12px', borderRadius: 7,
        background: 'rgba(249,115,22,0.06)', border: '1px solid rgba(249,115,22,0.2)',
        fontSize: 12, color: 'var(--muted3)', lineHeight: 1.6,
      }}>
        <strong style={{ color: 'var(--orange)' }}>Available endpoints</strong><br />
        <code style={{ fontFamily: 'var(--mono)', fontSize: 11 }}>GET&nbsp; /v1/models</code> — model list<br />
        <code style={{ fontFamily: 'var(--mono)', fontSize: 11 }}>POST /v1/chat/completions</code> — streaming + non-streaming
      </div>
    </SettingsSection>
  )
}

// ── SettingsDrawer ────────────────────────────────────────────

function LearningSettingsTab({ standalone = false }: { standalone?: boolean } = {}) {
  const rememberPanel = useRef<HTMLDetailsElement>(null)
  const reviewPanel = useRef<HTMLDivElement>(null)
  const [snapshot, setSnapshot] = useState<aiden.WorkbenchLearningSnapshot | null>(null)
  const [review, setReview] = useState<aiden.WorkbenchLearningReview | null>(null)
  const [filter, setFilter] = useState<'all' | 'preferences' | 'corrections' | 'workspace' | 'skills'>('all')
  const [draft, setDraft] = useState('')
  const [subject, setSubject] = useState('user.preference')
  const [scopeKind, setScopeKind] = useState<aiden.WorkbenchLearningScopeKind>('REPOSITORY')
  const [query, setQuery] = useState('')
  const [contextPreview, setContextPreview] = useState<{ items: aiden.WorkbenchLearningEntry[]; context: string } | null>(null)
  const [edit, setEdit] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const reviewRequest = useRef(0)
  useEffect(() => () => { reviewRequest.current++ }, [])
  useEffect(() => { if (review) { reviewPanel.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }); reviewPanel.current?.focus() } }, [review])
  const refresh = useCallback(async () => {
    setError(null)
    try { const next = await aiden.loadLearning(); setSnapshot(next); setContextPreview(null)
      if (next.scopes?.length) setScopeKind(current => next.scopes!.some(scope => scope.kind === current) ? current : next.scopes![0].kind)
    }
    catch (cause) { setError(cause instanceof Error ? cause.message : 'Learning is unavailable') }
  }, [])
  useEffect(() => { void refresh() }, [refresh])

  const idempotencyKey = () => typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `learning-${Date.now()}`
  const openReview = async (entryId: string) => {
    const request = ++reviewRequest.current
    setBusy(true); setError(null)
    try { const value = await aiden.loadLearningReview(entryId); if (request !== reviewRequest.current) return; setReview(value); setEdit(value.entry.content ?? '') }
    catch (cause) { if (request === reviewRequest.current) setError(cause instanceof Error ? cause.message : 'Learning review is unavailable') }
    finally { if (request === reviewRequest.current) setBusy(false) }
  }
  useEffect(() => {
    const requested = new URLSearchParams(window.location.search).get('context')
    if (requested) void openReview(requested)
  }, [])
  const mutate = async (operation: () => Promise<unknown>, reopen?: string) => {
    setBusy(true); setError(null)
    try { await operation(); await refresh(); if (reopen) await openReview(reopen); else setReview(null); return true }
    catch (cause) { setError(cause instanceof Error ? cause.message : 'Learning change failed'); return false }
    finally { setBusy(false) }
  }
  const exportJson = async () => {
    setBusy(true); setError(null)
    try {
      const value = await aiden.exportLearning()
      const url = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' }))
      const anchor = document.createElement('a'); anchor.href = url; anchor.download = 'aiden-learning-export.json'; anchor.click()
      URL.revokeObjectURL(url)
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Learning export failed') }
    finally { setBusy(false) }
  }
  const accepts = (entry: aiden.WorkbenchLearningEntry) => filter === 'all'
    || (filter === 'preferences' && entry.type === 'USER_PREFERENCE')
    || (filter === 'corrections' && entry.type === 'USER_CORRECTION')
    || (filter === 'workspace' && ['WORKSPACE_CONVENTION', 'VERIFIED_PROCEDURE_LESSON', 'TOOL_RELIABILITY_LESSON'].includes(entry.type))
    || (filter === 'skills' && entry.type === 'SKILL_RELIABILITY')
  const cards = (entries: aiden.WorkbenchLearningEntry[]) => entries.filter(accepts).map((entry) => (
    <article className="learning-card" key={entry.id}>
      <div><strong>{entry.content ?? '[learned content deleted]'}</strong><span>{entry.confidence} · {entry.lifecycle} · {entry.scope.kind.replace(/_/g, ' ')}</span>
        <small>Updated {new Date(entry.updatedAt).toLocaleString()} · {entry.expiresAt === null ? 'No time expiry; sources can still become stale' : `Expires ${new Date(entry.expiresAt).toLocaleString()}`}</small></div>
      <button type="button" disabled={busy} onClick={() => { void openReview(entry.id) }}>Review</button>
    </article>
  ))

  return (
    <SettingsSection title={standalone ? 'Brain' : 'What Aiden has learned'}>
      <div className="brain-workspace">
      <div className="product-toolbar brain-tools"><p>Your project context, with sources you can inspect.</p><div className="learning-actions">
        <button type="button" disabled={busy} onClick={() => { void refresh() }}>Refresh</button>
        <button type="button" disabled={busy} onClick={() => { void exportJson() }}>Export JSON</button>
      </div></div>
      {error && <p className="learning-error" role="alert">{error}</p>}
      {!snapshot && !error && <p role="status">Loading your knowledge…</p>}
      {snapshot && <BrainExplorer snapshot={snapshot} busy={busy} onReview={id => { void openReview(id) }} onRemember={() => {
        if (rememberPanel.current) { rememberPanel.current.open = true; rememberPanel.current.scrollIntoView({ behavior: 'smooth', block: 'start' }); rememberPanel.current.querySelector('textarea')?.focus() }
      }} />}
      <details ref={rememberPanel} className="product-panel brain-capture"><summary>Remember something</summary>
      <p className="product-footnote">Add a preference or project detail in your own words. Choose where Aiden may use it.</p>
      <label>Context scope<select aria-label="Context scope" value={scopeKind} disabled={busy} onChange={event => { setScopeKind(event.target.value as aiden.WorkbenchLearningScopeKind); setContextPreview(null) }}>
        {(snapshot?.scopes ?? []).map(scope => <option key={`${scope.kind}:${scope.key}`} value={scope.kind}>{knowledgeScopeLabel(scope.kind)}</option>)}
      </select></label>
      {scopeKind === 'USER_GLOBAL' && <p role="note">User-global context is shared across your workspaces by your explicit choice. Use repository scope for project-only facts.</p>}
      {snapshot && !snapshot.enabled && <p className="learning-notice">New capture and use are unavailable. Inspect, export, archive, and delete remain available.</p>}
      <form className="learning-remember" onSubmit={(event) => {
        event.preventDefault()
        if (!draft.trim()) return
        void mutate(() => aiden.rememberLearning({
          content: draft.trim(), subjectKey: subject.trim() || 'user.preference', type: 'USER_PREFERENCE',
          scopeKind, idempotencyKey: idempotencyKey(),
        })).then(saved => { if (saved) setDraft('') })
      }}>
        <label>Remember this<textarea value={draft} disabled={!snapshot?.enabled || busy} onChange={(event) => setDraft(event.target.value)} placeholder="A preference or repository convention you explicitly want Aiden to remember" /></label>
        <details><summary>Advanced subject key</summary><input value={subject} disabled={!snapshot?.enabled || busy} onChange={(event) => setSubject(event.target.value)} aria-label="Learning subject" /></details>
        <button type="submit" disabled={!snapshot?.enabled || busy || !draft.trim()}>Remember this</button>
      </form>
      </details>
      <details className="product-panel brain-capture"><summary>Preview context for a task</summary>
      <p className="product-footnote">Find out what would be supplied to a task, without running it. Uses the context scope selected above.</p>
      <form className="learning-remember" onSubmit={event => {
        event.preventDefault(); setBusy(true); setError(null); setContextPreview(null)
        void aiden.previewLearning(query, scopeKind).then(setContextPreview)
          .catch(cause => setError(cause instanceof Error ? cause.message : 'Context preview failed')).finally(() => setBusy(false))
      }}>
        <label>Preview context for a task<input aria-label="Context task" value={query} maxLength={4000} onChange={event => { setQuery(event.target.value); setContextPreview(null) }} /></label>
        <button type="submit" disabled={busy || !query.trim() || !snapshot?.enabled}>Preview matching context</button>
      </form>
      {contextPreview && <section aria-label="Context preview"><p>{contextPreview.items.length} matching entries. This is a preview, not proof of use in an earlier Job.</p>
        {cards(contextPreview.items)}<details><summary>Exact bounded context</summary><pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{contextPreview.context || 'No eligible matching context.'}</pre></details>
      </section>}
      </details>
      <details className="product-panel"><summary>Context controls &amp; policies</summary>
      <p style={settingsTextStyle}>Evidence-linked context stays local and never grants permission, approval, budget, or execution authority.</p>
      <p style={settingsTextStyle}>Trusted means supported by its recorded source, not universally correct. Explicit preferences are user-stated; model prose alone is not trusted.</p>
      <div className="learning-filters" aria-label="Learning filters">
        {([['all', 'All'], ['preferences', 'Preferences'], ['corrections', 'Corrections'], ['workspace', 'Workspace lessons'], ['skills', 'Skill reliability']] as const).map(([id, label]) => (
          <button type="button" className={filter === id ? 'is-active' : ''} key={id} onClick={() => setFilter(id)}>{label}</button>
        ))}
      </div>
      {snapshot && <div className="learning-groups">
        {([['Trusted', snapshot.trusted], ['Needs review', snapshot.needsReview], ['Archived', snapshot.archived]] as const).map(([title, entries]) => (
          <section key={title}><h4>{title} <span>{entries.filter(accepts).length}</span></h4>{entries.filter(accepts).length ? cards(entries) : <p>No matching items.</p>}</section>
        ))}
        <section><h4>Conflicts <span>{snapshot.conflicts.length}</span></h4>
          {snapshot.conflicts.length ? snapshot.conflicts.map((conflict) => <button className="learning-conflict" type="button" key={conflict.id} onClick={() => { void openReview(conflict.leftEntryId) }}>Needs review · {conflict.reasonCode.replace(/_/g, ' ')}</button>) : <p>No unresolved conflicts.</p>}
        </section>
      </div>}
      </details>
      {review && <div ref={reviewPanel} tabIndex={-1} className="learning-review product-panel" role="dialog" aria-label="Learning review">
        <div className="learning-review-head"><h4>Review learned context</h4><button type="button" onClick={() => setReview(null)}>Close</button></div>
        <textarea value={edit} disabled={!snapshot?.enabled || busy || review.entry.lifecycle === 'DELETED'} onChange={(event) => setEdit(event.target.value)} />
        <p>Editing preserves history.</p>
        <dl>
          <dt>Status</dt><dd>{review.entry.confidence} · {review.entry.lifecycle}</dd>
          <dt>Scope</dt><dd>{review.entry.scope.kind} · {review.entry.scope.key}</dd>
          <dt>Expiry</dt><dd>{review.entry.expiresAt === null ? 'No expiry' : new Date(review.entry.expiresAt).toLocaleString()}</dd>
          <dt>Why Aiden remembers this</dt><dd>{review.sources.map((source) => `${source.kind} · ${source.verification} · ${new Date(source.occurredAt).toLocaleString()}`).join(', ') || 'No active source content'}</dd>
          <dt>Evidence</dt><dd>{review.sources.map((source) => source.evidenceId ?? source.identity).join(', ')}</dd>
          <dt>Source records</dt><dd>{review.sources.map((source) => [
            source.presenceId, source.automationId, source.skillName, source.recoveryId,
          ].filter(Boolean).join(' · ') || source.identity).join(', ')}</dd>
          <dt>History</dt><dd>{review.history.map((event) => `${event.type} v${event.entryVersion}`).join(' → ')}</dd>
        </dl>
        <div className="learning-actions">
          <button type="button" disabled={!snapshot?.enabled || busy || review.entry.lifecycle === 'DELETED' || review.entry.confidence === 'TRUSTED'} onClick={() => {
            if (window.confirm('Confirm this as your own context? This records your statement; it does not verify external claims.')) void mutate(() => aiden.editLearning(review.entry.id, { expectedVersion: review.entry.version, content: edit, idempotencyKey: idempotencyKey() }), review.entry.id)
          }}>Confirm as my context</button>
          <button type="button" disabled={!snapshot?.enabled || busy || edit.trim() === review.entry.content} onClick={() => { void mutate(() => aiden.editLearning(review.entry.id, { expectedVersion: review.entry.version, content: edit, idempotencyKey: idempotencyKey() }), review.entry.id) }}>Save edit</button>
          <button type="button" disabled={busy || review.entry.lifecycle === 'DELETED'} onClick={() => { void mutate(() => aiden.demoteLearning(review.entry.id, review.entry.version), review.entry.id) }}>Stop using automatically</button>
          <button type="button" disabled={busy || review.entry.lifecycle === 'DELETED'} onClick={() => { void mutate(() => aiden.archiveLearning(review.entry.id, review.entry.version), review.entry.id) }}>Archive</button>
          <button type="button" disabled={busy || review.entry.lifecycle === 'DELETED'} onClick={() => {
            if (window.confirm('Delete learned content permanently? Source Job and Evidence records remain.')) void mutate(() => aiden.deleteLearning(review.entry.id, review.entry.version))
          }}>Delete learned content</button>
        </div>
        {review.versions.length > 1 && <div className="learning-versions"><h4>Prior versions</h4>{review.versions.filter((version) => version.contentDigest !== review.entry.contentDigest).map((version) => (
          <button type="button" key={version.id} disabled={!snapshot?.enabled || busy} onClick={() => { void mutate(() => aiden.rollbackLearning(review.entry.id, { expectedVersion: review.entry.version, versionId: version.id, idempotencyKey: idempotencyKey() }), review.entry.id) }}>Roll back · {new Date(version.createdAt).toLocaleString()}</button>
        ))}</div>}
      </div>}
      </div>
    </SettingsSection>
  )
}

const SETTINGS_TABS = [
  { id: 'runtime', label: 'Readiness', section: 'General' },
  { id: 'account', label: 'Aiden account', section: 'General' },
  { id: 'model', label: 'AI & Models', section: 'General' },
  { id: 'coding', label: 'Coding', section: 'General' },
  { id: 'conversation', label: 'Conversation', section: 'General' },
  { id: 'appearance', label: 'Appearance', section: 'General' },
  { id: 'skills', label: 'Skills', section: 'Tools & connections' },
  { id: 'capabilities', label: 'Capabilities', section: 'Tools & connections' },
  { id: 'apps', label: 'Apps', section: 'Tools & connections' },
  { id: 'channels', label: 'Messaging', section: 'Tools & connections' },
  { id: 'mcp', label: 'MCP & external agents', section: 'Tools & connections' },
  { id: 'ide', label: 'IDE connections', section: 'Tools & connections' },
  { id: 'automations', label: 'Automations', section: 'Tools & connections' },
  { id: 'pro', label: 'Plan & Billing', section: 'About' },
  { id: 'updates', label: 'Updates', section: 'About' },
  { id: 'support', label: 'Support & diagnostics', section: 'About' },
  { id: 'sponsor', label: 'Sponsor', section: 'About' },
  { id: 'privacy', label: 'Privacy', section: 'About' },
  { id: 'legal', label: 'Legal', section: 'About' },
  { id: 'about', label: 'About', section: 'About' },
]

function CapabilitiesSettings() {
  const [snapshot, setSnapshot] = useState<aiden.CapabilityExtensionsSnapshot | null>(null)
  const [sourcePath, setSourcePath] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const refresh = useCallback(async () => {
    const value = await aiden.loadWorkbenchCapabilities()
    setSnapshot(value.extensions ?? null)
  }, [])
  useEffect(() => { void refresh().catch((cause) => setError(cause instanceof Error ? cause.message : 'Capabilities unavailable')) }, [refresh])
  const act = async (label: string, operation: () => Promise<aiden.CapabilityExtensionsSnapshot>) => {
    setBusy(label); setError(null)
    try { setSnapshot(await operation()) }
    catch (cause) { setError(cause instanceof Error ? cause.message : 'Capability operation failed') }
    finally { setBusy(null) }
  }
  if (!snapshot) return <p style={settingsTextStyle}>{error || 'Loading capability registry…'}</p>
  return (
    <div style={{ display: 'grid', gap: 10 }}>
      <p style={settingsTextStyle}>
        Execution: <strong style={{ color: snapshot.executionEnabled && snapshot.sandbox.available ? 'var(--green)' : 'var(--orange)' }}>
          {snapshot.executionEnabled ? (snapshot.sandbox.available ? 'Docker boundary ready' : 'Docker boundary unavailable') : 'Entitlement unavailable'}
        </strong>
      </p>
      <p style={settingsTextStyle}>{snapshot.sandbox.image}{snapshot.sandbox.reason ? ` · ${snapshot.sandbox.reason}` : ''}</p>
      <form onSubmit={(event) => {
        event.preventDefault()
        const value = sourcePath.trim()
        if (!value) return
        void act('install', () => aiden.installCapability(value)).then(() => setSourcePath(''))
      }} style={{ display: 'flex', gap: 6 }}>
        <input value={sourcePath} onChange={(event) => setSourcePath(event.target.value)} placeholder="Local capability folder" style={{ flex: 1, minWidth: 0, padding: 8, background: 'var(--bg2)', color: 'var(--text)', border: '1px solid var(--border)', borderRadius: 6 }} />
        <button type="submit" className="nav-btn" disabled={busy !== null || !sourcePath.trim()}>Install</button>
      </form>
      {snapshot.items.length === 0 && <p style={settingsTextStyle}>No capabilities installed.</p>}
      {snapshot.items.map((item) => {
        const latest = item.versions[item.versions.length - 1]
        const pendingPermissions = item.permissionChanges.added
        const statusLabel = pendingPermissions.length > 0
          ? 'New permissions need review'
          : item.health?.state === 'healthy' && item.active?.enabled
            ? 'Ready'
            : item.active?.enabled
              ? 'Degraded'
              : latest
                ? 'Update needs review'
                : 'Disabled'
        return (
          <div key={item.capabilityId} style={{ padding: 12, border: '1px solid var(--border)', borderRadius: 8, background: 'var(--bg2)', minWidth: 0 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'start' }}>
              <div style={{ minWidth: 0 }}>
                <strong style={{ color: 'var(--text)', overflowWrap: 'anywhere' }}>{item.displayName}</strong>
                <div style={{ ...settingsTextStyle, overflowWrap: 'anywhere' }}>{item.capabilityId}</div>
              </div>
              <span style={{ color: statusLabel === 'Ready' ? 'var(--green)' : statusLabel === 'Degraded' ? 'var(--red)' : 'var(--orange)', fontSize: 12 }}>{statusLabel}</span>
            </div>
            <p style={settingsTextStyle}>{item.active ? `Version ${item.active.version} is ${item.active.enabled ? 'enabled' : 'disabled'}.` : 'No version is active.'}</p>
            {pendingPermissions.length > 0 && <p style={{ ...settingsTextStyle, color: 'var(--orange)' }}>New permission review: {pendingPermissions.map((permission) => permission.kind).join(', ')}</p>}
            {item.rollbackTarget && <p style={settingsTextStyle}>Rollback available to {item.rollbackTarget.version}.</p>}
            <details><summary>Advanced details</summary><p style={{ ...settingsTextStyle, overflowWrap: 'anywhere' }}>Digest: {item.active?.digest ?? latest?.digest ?? '—'}</p><p style={settingsTextStyle}>Requested permissions: {item.requestedPermissions.map((permission) => permission.kind).join(', ') || 'none'}</p><p style={settingsTextStyle}>Granted permissions: {item.grantedPermissions.map((permission) => permission.permission).join(', ') || 'none'}</p><p style={settingsTextStyle}>Recent invocation: {item.recentInvocations[0]?.state ?? 'none'}</p></details>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {latest && (!item.active?.enabled || item.active.version !== latest.version) && <button type="button" className="nav-btn" disabled={busy !== null} onClick={() => {
                const permissions = item.requestedPermissions.map((permission) => `${permission.kind} ${JSON.stringify(permission.scope)}`).join('\n') || 'No permissions'
                if (window.confirm(`Activate ${item.displayName} ${latest.version}?\n\n${permissions}`)) void act('activate', () => aiden.activateCapability(item.capabilityId, latest.version))
              }}>Review and activate {latest.version}</button>}
              {item.active?.enabled && <button type="button" className="nav-btn" disabled={busy !== null} onClick={() => { void act('test', () => aiden.testCapability(item.capabilityId)) }}>Test health</button>}
              {item.active?.enabled && item.rollbackTarget && <button type="button" className="nav-btn" disabled={busy !== null} onClick={() => { void act('rollback', () => aiden.rollbackCapability(item.capabilityId)) }}>Rollback to {item.rollbackTarget.version}</button>}
              {item.active?.enabled && <button type="button" className="nav-btn" disabled={busy !== null} onClick={() => { void act('disable', () => aiden.disableCapability(item.capabilityId)) }}>Disable</button>}
              {latest && !item.active?.enabled && <button type="button" className="nav-btn" disabled={busy !== null} onClick={() => {
                if (window.confirm(`Uninstall ${item.displayName} ${latest.version}?`)) void act('uninstall', () => aiden.uninstallCapability(item.capabilityId, latest.version))
              }}>Uninstall {latest.version}</button>}
            </div>
          </div>
        )
      })}
      <button type="button" className="nav-btn" disabled={busy !== null} onClick={() => { void refresh() }}>Refresh</button>
      {error && <p role="alert" style={{ ...settingsTextStyle, color: 'var(--red)' }}>{error}</p>}
    </div>
  )
}

function ReadinessSettings({ sessionId, onOpenModels, onOpenApps }: {
  sessionId: string
  onOpenModels: () => void
  onOpenApps: () => void
}) {
  const { snapshot, error: readinessError, checking, refresh } = useReadinessSnapshot(sessionId)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const grantBrowser = async () => {
    setBusy(true); setError(null)
    try {
      const setup = await aiden.loadBrowserSetup()
      if (!window.confirm(`Enable Aiden's local browser tools?\n\nPermissions: ${setup.permissions.join(', ')}.\n\nAiden uses an isolated workspace profile by default. This does not sign into websites or approve sensitive actions.`)) return
      await aiden.grantBrowserPermission(); await refresh()
    }
    catch (cause) { setError(cause instanceof Error ? cause.message : 'Browser permission could not be granted') }
    finally { setBusy(false) }
  }
  const summary = snapshot ? presentReadinessSummary(snapshot) : null
  return (
    <div style={{ display: 'grid', gap: 8 }}>
      {error || readinessError ? <p role="alert" style={{ ...settingsTextStyle, color: 'var(--red)' }}>{error || readinessError}</p>
        : checking || !snapshot ? <p role="status" style={settingsTextStyle}>Checking system readiness…</p>
        : <>
      {summary && <div className={`readiness-summary is-${summary.tone}`}><strong>{summary.title}</strong><span>{summary.detail}</span></div>}
      {snapshot.items.map((item) => (
        <div key={item.id} style={{ padding: '10px 12px', border: '1px solid var(--border)', borderRadius: 8, background: 'var(--bg2)' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10 }}>
            <strong style={{ color: 'var(--text)', fontSize: 12 }}>{item.title}</strong>
            <StatusBadge tone={presentReadinessItem(item).tone}>{presentReadinessItem(item).label}</StatusBadge>
          </div>
          <p style={{ ...settingsTextStyle, margin: '6px 0 0' }}>{item.detail}</p>
          {item.id === 'browser' && <details style={settingsTextStyle}>
            <summary>Browser setup and privacy</summary>
            <p>Use a local Chrome or Edge installation. Aiden keeps the workspace browser profile separate from your everyday browser. Website sign-in stays in that profile.</p>
            <p>Connect a model, allow browser access, then ask Aiden to inspect a page you own. Review the target and permissions before any change. Use Take control for login; return control explicitly when finished.</p>
            <p>Existing-browser attachment is optional and explicit in the Aiden terminal: <code>/browser attach</code>. Never expose its debugging port to a public network.</p>
            <p>Origin and file access, action budgets and cancellation remain enforced. Downloads are untrusted files; Aiden does not run them automatically. Background workers, WebSockets and unrestricted page scripts are not supported by the scoped browser route.</p>
          </details>}
          {item.availableActions.includes('manage_provider') && <button type="button" className="nav-btn" onClick={onOpenModels}>Manage AI & Models</button>}
          {item.availableActions.includes('manage_apps') && <button type="button" className="nav-btn" onClick={onOpenApps}>Manage Apps</button>}
          {item.availableActions.includes('review_browser_permission') && <button type="button" className="nav-btn" disabled={busy} onClick={() => { void grantBrowser() }}>{busy ? 'Granting…' : 'Review and grant browser permission'}</button>}
        </div>
      ))}
      </>}
      <button type="button" className="nav-btn" disabled={busy} aria-disabled={checking || undefined} aria-busy={checking || undefined} onClick={() => { if (!checking) { setError(null); void refresh() } }}>{checking ? 'Checking readiness…' : error || readinessError ? 'Recheck' : 'Refresh readiness'}</button>
    </div>
  )
}

function AIModelsSettings({ sessionId, readOnly }: { sessionId: string; readOnly: boolean }) {
  const [effortChoice, setEffortChoice] = useState<{ providerId: string; modelId: string; effort: string | null } | null>(null)
  const [connectionKind, setConnectionKind] = useState<ModelConnectionKind | null>(null)
  const [snapshot, setSnapshot] = useState<aiden.WorkbenchProviderSnapshot | null>(null)
  const [providerId, setProviderId] = useState('')
  const [modelChoice, setModelId] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [auth, setAuth] = useState<aiden.WorkbenchAuthSession | null>(null)
  const [authCopy, setAuthCopy] = useState('')
  const authPending = auth?.state === 'starting' || auth?.state === 'waiting_for_user'
  const providerLoadGeneration = useRef(0)
  const providerScope = useRef(sessionId)
  providerScope.current = sessionId
  const reload = useCallback(async () => {
    if (providerScope.current !== sessionId) return
    const generation = ++providerLoadGeneration.current
    setError(null)
    try {
      const next = await aiden.loadProviderSetup(sessionId)
      if (providerScope.current !== sessionId || generation !== providerLoadGeneration.current) return
      setSnapshot(next)
      const selected = next.sessionSelection ?? next.defaultSelection
      const destination = parseWorkbenchDestination(window.location.search)
      const requested = destination.settings === 'model' ? destination.connectionKind : undefined
      const initialProvider = next.providers.find((item) => item.id === selected?.providerId && (!requested || modelConnectionKind(item.authKinds) === requested))
        ?? next.providers.find((item) => !requested || modelConnectionKind(item.authKinds) === requested)
      const nextKind = requested ?? (initialProvider ? modelConnectionKind(initialProvider.authKinds) : null)
      setConnectionKind((current) => current ?? nextKind)
      setProviderId((current) => current || initialProvider?.id || '')
      setModelId((current) => current || (initialProvider?.id === selected?.providerId ? selected?.modelId : initialProvider?.models[0]?.id) || '')
    } catch (cause) { if (providerScope.current === sessionId && generation === providerLoadGeneration.current) setError(cause instanceof Error ? cause.message : 'Provider setup is unavailable') }
  }, [sessionId])
  useEffect(() => { setSnapshot(null); setProviderId(''); setModelId(''); setEffortChoice(null); setAuth(null); void reload(); return () => { providerLoadGeneration.current += 1 } }, [reload])
  useEffect(() => {
    if (!auth || !authPending) return
    let active = true
    const timer = window.setInterval(() => {
      void aiden.loadProviderAuthSession(auth.authSessionId).then((next) => {
        if (!active) return
        setAuth(current => current?.authSessionId === next.authSessionId && ['starting', 'waiting_for_user'].includes(current.state) ? next : current)
        if (next.state === 'connected') void reload()
      }).catch(() => undefined)
    }, 1_000)
    return () => { active = false; window.clearInterval(timer) }
  }, [auth, authPending, reload])
  const copyAuthValue = async (value: string, label: string) => {
    try { await navigator.clipboard.writeText(value); setAuthCopy(`${label} copied.`) }
    catch { setAuthCopy(`Select and copy the ${label.toLowerCase()} shown above.`) }
  }
  const provider = snapshot?.providers.find((item) => item.id === providerId) ?? null
  const modelId = provider?.models.some((model) => model.id === modelChoice) ? modelChoice : provider?.models[0]?.id ?? ''
  const selected = snapshot?.sessionSelection ?? snapshot?.defaultSelection
  const effortLevels = provider?.models.find((model) => model.id === modelId)?.reasoningLevels ?? []
  const selectedEffort = selected?.providerId === providerId && selected.modelId === modelId ? selected.reasoningEffort : undefined
  const candidateEffort = effortChoice?.providerId === providerId && effortChoice.modelId === modelId ? effortChoice.effort : selectedEffort
  const reasoningEffort = candidateEffort && effortLevels.includes(candidateEffort) ? candidateEffort : null
  const updateEffort = (effort: string | null) => setEffortChoice({ providerId, modelId, effort })
  const modelOptions = { providerId, modelId, ...(effortLevels.length ? { reasoningEffort } : {}) }
  const chooseProvider = (nextId: string) => {
    setEffortChoice(null)
    setProviderId(nextId)
    setModelId(snapshot?.providers.find((item) => item.id === nextId)?.models[0]?.id || '')
    setError(null)
  }
  const chooseConnection = (kind: ModelConnectionKind) => {
    setConnectionKind(kind)
    const match = snapshot?.providers.find((item) => item.id === providerId && modelConnectionKind(item.authKinds) === kind)
      ?? snapshot?.providers.find((item) => modelConnectionKind(item.authKinds) === kind)
    if (match?.id !== providerId) chooseProvider(match?.id ?? '')
    window.history.replaceState(window.history.state, '', applyWorkbenchDestination(window.location.href, { settings: 'model', connectionKind: kind }))
  }
  const act = async (label: string, operation: () => Promise<unknown>) => {
    setBusy(label); setError(null)
    try { await operation(); await reload() }
    catch (cause) { setError(cause instanceof Error ? cause.message : 'Provider operation failed') }
    finally { setBusy(null) }
  }
  const submitCredential = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!provider || !modelId) return
    const form = event.currentTarget
    const credential = String(new FormData(form).get('credential') ?? '').trim()
    if (!credential) { setError('API key is required'); return }
    await act(provider.configured ? 'replace' : 'connect', () => provider.configured
      ? aiden.replaceProviderCredential({ providerId, modelId, credential })
      : aiden.connectProvider({ providerId, modelId, credential }))
    form.reset()
  }
  if (!snapshot) return <p style={settingsTextStyle}>{error || 'Loading provider authority…'}</p>
  const activationInstruction = setupActivationInstruction(readOnly, snapshot)
  const selectionLabel = (selection: { providerId: string; modelId: string } | null) => selection
    ? `${snapshot.providers.find((item) => item.id === selection.providerId)?.displayName ?? selection.providerId} · ${selection.modelId}`
    : 'Not configured'
  return (
    <div style={{ display: 'grid', gap: 12 }}>
      <p style={settingsTextStyle}>Connect your model to start working. An Aiden account is optional and separate from your model provider.</p>
      <ModelConnectionChoices selected={connectionKind} disabled={busy !== null} onSelect={chooseConnection} />
      <p style={settingsTextStyle}>{snapshot.secretStorage.available && snapshot.secretStorage.protectedByOs
        ? <>Credentials are handled by the local backend and protected by <strong style={{ color: 'var(--text)' }}>{snapshot.secretStorage.backend}</strong>. They are not saved in browser storage.</>
        : <>Protected credential storage is unavailable. API-key entry is disabled. {snapshot.secretStorage.detail}</>}</p>
      {activationInstruction && <p role="status" style={{ ...settingsTextStyle, padding: 10, border: '1px solid var(--border)', borderRadius: 8 }}>{activationInstruction}</p>}
      <div style={{ display: 'grid', gap: 4, padding: 10, border: '1px solid var(--border)', borderRadius: 8, background: 'var(--bg2)' }}>
        <span style={settingsTextStyle}>Current chat: <strong style={{ color: 'var(--text)' }}>{snapshot.sessionSelection ? selectionLabel(snapshot.sessionSelection) : 'Uses the future default'}</strong></span>
        <span style={settingsTextStyle}>Future default: <strong style={{ color: 'var(--text)' }}>{selectionLabel(snapshot.defaultSelection)}</strong></span>
      </div>
      <label style={settingsTextStyle}>Provider
        <select disabled={busy !== null} value={providerId} onChange={(event) => chooseProvider(event.target.value)} style={{ width: '100%', marginTop: 5, padding: 8, background: 'var(--bg2)', color: 'var(--text)', border: '1px solid var(--border)', borderRadius: 6 }}>
          <option value="" disabled>Choose a provider</option>
          {snapshot.providers.filter((item) => !connectionKind || modelConnectionKind(item.authKinds) === connectionKind).map((item) => <option key={item.id} value={item.id}>{item.displayName}</option>)}
        </select>
      </label>
      {connectionKind && !snapshot.providers.some((item) => modelConnectionKind(item.authKinds) === connectionKind) && <p role="status" style={settingsTextStyle}>No supported provider for this connection method is available in this runtime. Choose another method.</p>}
      {provider && (
        <>
          <div style={{ padding: 10, border: '1px solid var(--border)', borderRadius: 8, background: 'var(--bg2)' }}>
            <strong style={{ color: 'var(--text)' }}>{provider.displayName}</strong>
            <p style={{ ...settingsTextStyle, margin: '5px 0' }}>{provider.description}</p>
            <span style={{ color: provider.healthy ? 'var(--green)' : provider.configured ? 'var(--orange)' : 'var(--muted2)', fontSize: 11, fontFamily: 'var(--mono)' }}>{provider.connectionState.replace(/_/g, ' ')}{provider.credentialHint ? ` · ${provider.credentialHint}` : ''}</span>
          </div>
          <label style={settingsTextStyle}>Model
            <select value={modelId} onChange={(event) => { setModelId(event.target.value); setEffortChoice(null) }} style={{ width: '100%', marginTop: 5, padding: 8, background: 'var(--bg2)', color: 'var(--text)', border: '1px solid var(--border)', borderRadius: 6 }}>
              {provider.models.map((model) => <option key={model.id} value={model.id}>{model.displayName}{model.catalogueStatus === 'listed' ? ' · Listed for your account' : model.catalogueStatus === 'not_listed' ? ' · Not listed' : model.catalogueStatus === 'unverified' ? ' · Availability unchecked' : ''}</option>)}
            </select>
          </label>
          {effortLevels.length > 0 && (
            <fieldset disabled={busy !== null} style={{ display: 'grid', gap: 6, border: '1px solid var(--border)', borderRadius: 6 }}>
              <legend>Reasoning</legend>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {effortLevels.includes('low') && <button type="button" className="nav-btn" aria-pressed={reasoningEffort === 'low'} onClick={() => updateEffort(selectReasoningProfile(providerId, modelId, 'fast', effortLevels).reasoningEffort)}>Aiden Fast</button>}
                {effortLevels.includes('high') && <button type="button" className="nav-btn" aria-pressed={reasoningEffort === 'high'} onClick={() => updateEffort(selectReasoningProfile(providerId, modelId, 'thinking', effortLevels).reasoningEffort)}>Aiden Thinking</button>}
              </div>
              <label style={settingsTextStyle}>Thinking level
                <select value={reasoningEffort ?? ''} onChange={(event) => updateEffort(event.target.value || null)}>
                  <option value="">Provider default</option>
                  {effortLevels.map((level) => <option key={level} value={level}>{level}</option>)}
                </select>
              </label>
            </fieldset>
          )}
          {provider.authKinds.includes('local') && <p style={settingsTextStyle}>Start Ollama on this computer and install a model, then select Refresh models. Aiden does not download models automatically.</p>}
          {provider.models.length === 0 && <p role="status" style={settingsTextStyle}>No models are available. Check the provider connection and refresh models.</p>}
          {provider.authKinds.includes('api_key') && (
            <form onSubmit={(event) => { void submitCredential(event) }} style={{ display: 'grid', gap: 7 }}>
              <input name="credential" aria-label="Provider API key" disabled={busy !== null || !snapshot.secretStorage.available || !snapshot.secretStorage.protectedByOs} type="password" autoComplete="off" placeholder={provider.configured ? 'Enter replacement API key' : 'Enter API key'} style={{ padding: 8, background: 'var(--bg2)', color: 'var(--text)', border: '1px solid var(--border)', borderRadius: 6 }} />
              <button type="submit" className="nav-btn" disabled={busy !== null || !modelId || !snapshot.secretStorage.available || !snapshot.secretStorage.protectedByOs}>{provider.configured ? 'Replace credential' : 'Connect and verify'}</button>
            </form>
          )}
          {provider.authKinds.includes('oauth') && (
            <button type="button" className="nav-btn" disabled={busy !== null || authPending} onClick={() => {
              setBusy('oauth'); setError(null); setAuthCopy('')
              void aiden.startProviderOAuth(provider.id).then(setAuth).catch((cause) => setError(cause instanceof Error ? cause.message : 'Sign-in failed')).finally(() => setBusy(null))
            }}>Connect with {provider.displayName}</button>
          )}
          {auth?.providerId === provider.id && <section className="surface-card provider-sign-in" aria-label="Provider sign-in">
            <p role="status">{{
              starting: 'Requesting sign-in…', waiting_for_user: 'Waiting for your approval', connected: 'Connected and verified',
              denied: 'Authorization denied. Start again when ready.', expired: 'The code expired. Request a fresh code.',
              cancelled: 'Sign-in cancelled.', failed: 'Sign-in could not be verified. Try again.',
            }[auth.state]}</p>
            {authPending && auth.verificationUri === 'https://auth.openai.com/codex/device' && auth.userCode && <>
              <p>Enter <code>{auth.userCode}</code> on the official sign-in page. This code is for you alone.</p>
              <a href={auth.verificationUri} target="_blank" rel="noopener noreferrer">{auth.verificationUri}</a>
              <div className="onboarding-actions">
                <button className="nav-btn" type="button" onClick={() => void copyAuthValue(auth.userCode!, 'Code')}>Copy Code</button>
                <button className="nav-btn" type="button" onClick={() => void copyAuthValue(auth.verificationUri!, 'URL')}>Copy URL</button>
                <a className="nav-btn" href={auth.verificationUri} target="_blank" rel="noopener noreferrer">Open Sign-in Page</a>
              </div>
            </>}
            {authPending && <button className="nav-btn" type="button" disabled={busy !== null} onClick={() => {
              setBusy('cancel-oauth')
              void aiden.cancelProviderAuthSession(auth.authSessionId).then(setAuth)
                .catch(() => setError('Cancellation could not be confirmed.')).finally(() => setBusy(null))
            }}>Cancel sign-in</button>}
            {authCopy && <p role="status">{authCopy}</p>}
          </section>}
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            <button type="button" className="nav-btn" disabled={busy !== null || !modelId} onClick={() => { void act('test', () => aiden.testProvider({ providerId, modelId })) }}>Test connection</button>
            <button type="button" className="nav-btn" disabled={busy !== null || !modelId || !sessionId} onClick={() => { void act('session', () => aiden.setSessionModel({ sessionId, ...modelOptions })) }}>Use for this chat</button>
            <button type="button" className="nav-btn" disabled={busy !== null || !modelId} onClick={() => { void act('default', () => aiden.setDefaultModel(modelOptions)) }}>Make default</button>
            <button type="button" className="nav-btn" disabled={busy !== null} onClick={() => { void act('models', () => aiden.refreshProviderModels(providerId)) }}>Refresh models</button>
            {provider.configured && <button type="button" className="nav-btn" disabled={busy !== null} onClick={() => { void act('disconnect', () => aiden.disconnectProvider(providerId)) }}>Disconnect</button>}
          </div>
          <p style={settingsTextStyle}>Changes affect future Jobs. A running Job keeps the provider, model, and reasoning setting captured when it was admitted.</p>
        </>
      )}
      {error && <p role="alert" style={{ ...settingsTextStyle, color: 'var(--red)' }}>{error}</p>}
    </div>
  )
}

function SettingsDrawer() {
  const {
    settingsTab, setSettingsTab, setSettingsOpen, setConversations, setMessages,
    licenseStatus, licenseKey, setLicenseKey, activatingKey, licenseMsg, setLicenseMsg,
    validateKey, refreshCommercialStatus, setPricingOpen, runtimeVersion, runtimeEdition,
    activeProvider, activeModel, runtimeConnection, executionAvailable,
    executionQueue, workbenchReadOnly, capabilities, startNewChat, clearCurrentView,
    appearance, setAppearance, density, setDensity, setMainView, openWorkbenchDestination, resumeOnboarding, sessionId,
    selectedContext, currentConvId,
  } = useDevOS()
  const drawerRef = useRef<HTMLDialogElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    const drawer = drawerRef.current
    if (!drawer) return
    const opener = document.activeElement
    drawer.showModal()
    closeRef.current?.focus()
    return () => {
      drawer.close()
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus()
    }
  }, [])

  const modelSessionId = selectedContext.sessionId || currentConvId || sessionId
  const [codingHealth, setCodingHealth] = useState<aiden.ExternalCodingHealth | null>(null)
  const [codingHealthError, setCodingHealthError] = useState<string | null>(null)
  const [codingSaving, setCodingSaving] = useState(false)
  const [diagnosticSummary, setDiagnosticSummary] = useState('')
  const [diagnosticBusy, setDiagnosticBusy] = useState(false)
  const [diagnosticError, setDiagnosticError] = useState<string | null>(null)
  const [diagnosticCopied, setDiagnosticCopied] = useState(false)

  const runDiagnostics = async () => {
    setDiagnosticBusy(true)
    setDiagnosticError(null)
    setDiagnosticCopied(false)
    try {
      const readiness = await aiden.loadSystemReadiness(sessionId)
      setDiagnosticSummary(buildSanitizedDiagnosticSummary({
        runtimeVersion,
        connection: runtimeConnection,
        provider: activeProvider,
        model: activeModel,
        executionAvailable,
        queue: executionQueue,
        readiness,
      }))
    } catch (cause) {
      setDiagnosticSummary('')
      setDiagnosticError(cause instanceof Error ? cause.message : 'Diagnostics could not be completed')
    } finally {
      setDiagnosticBusy(false)
    }
  }

  const copyDiagnostics = async () => {
    if (!diagnosticSummary) return
    try {
      await navigator.clipboard.writeText(diagnosticSummary)
      setDiagnosticCopied(true)
    } catch {
      setDiagnosticError('The diagnostic summary could not be copied. Select the text below and copy it manually.')
    }
  }

  useEffect(() => {
    if (settingsTab !== 'coding') return
    let current = true
    setCodingHealthError(null)
    void aiden.loadExternalCodingHealth()
      .then((health) => { if (current) setCodingHealth(health) })
      .catch((error) => {
        if (!current) return
        setCodingHealth(null)
        setCodingHealthError(error instanceof Error ? error.message : 'External coding health unavailable')
      })
    return () => { current = false }
  }, [settingsTab])

  return (
    <dialog
      ref={drawerRef}
      className="settings-drawer"
      aria-labelledby="workbench-settings-title"
      onCancel={(event) => { event.preventDefault(); setSettingsOpen(false) }}
      onClick={(event) => {
        if (event.target !== event.currentTarget) return
        const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect()
        if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) setSettingsOpen(false)
      }}
      style={{
        position: 'fixed', inset: '0 0 0 auto', margin: 0, height: '100%', maxHeight: 'none', maxWidth: 'none',
        padding: 0, border: 0, color: 'inherit',
        background: 'var(--bg1)', borderLeft: '1px solid var(--border)',
        zIndex: 201, flexDirection: 'column',
        animation: 'slideIn 0.25s ease-out',
      }}>
        {/* Header */}
        <div className="settings-header" style={{
          height: 52, display: 'flex', alignItems: 'center',
          justifyContent: 'space-between', padding: '0 20px',
          borderBottom: '1px solid var(--border)', flexShrink: 0,
        }}>
          <span id="workbench-settings-title" style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontFamily: 'var(--sans)', fontSize: 14, fontWeight: 650, color: 'var(--text)' }}><ProductIcon name="settings" size={17} />Settings</span>
          <button ref={closeRef} type="button" onClick={() => setSettingsOpen(false)} style={{
            background: 'none', border: 'none', color: 'var(--muted)',
            cursor: 'pointer', fontSize: 18, padding: '0 4px',
          }} aria-label="Close settings"><ProductIcon name="close" size={18} /></button>
        </div>

        <div className="settings-body">
        <label className="settings-mobile-navigation"><span>Settings section</span><select value={settingsTab} onChange={(event) => setSettingsTab(event.target.value)}>{SETTINGS_TABS.map((tab) => <option key={tab.id} value={tab.id}>{tab.label}</option>)}</select></label>
        {/* Tabs */}
        <nav className="settings-navigation" aria-label="Settings sections">
          {SETTINGS_TABS.map((tab, index) => (
            <Fragment key={tab.id}>
            {(index === 0 || SETTINGS_TABS[index - 1]?.section !== tab.section) && <span className="settings-section-label">{tab.section}</span>}
            <button onClick={() => setSettingsTab(tab.id)} style={{
              textAlign: 'left', padding: '7px 12px', borderRadius: 5,
              background: settingsTab === tab.id ? 'var(--bg2)' : 'transparent',
              border: 'none',
              borderLeft: `2px solid ${settingsTab === tab.id ? 'var(--orange)' : 'transparent'}`,
              color: settingsTab === tab.id ? 'var(--text)' : 'var(--muted2)',
              fontFamily: 'var(--mono)', fontSize: 12, cursor: 'pointer',
              transition: 'all 0.15s',
            }}>
              {tab.label}
            </button>
            </Fragment>
          ))}
        </nav>

        {/* Content */}
        <div className="settings-content">
          {settingsTab === 'runtime' && (
            <>
              <SettingsSection title="System Readiness">
                <ProductButton variant="secondary" onClick={resumeOnboarding}>Resume guided setup</ProductButton>
                <p style={settingsTextStyle}><strong style={{ color: 'var(--text)' }}>Aiden v{runtimeVersion}</strong></p>
                <p style={settingsTextStyle}>Connection: <strong style={{ color: 'var(--text)' }}>{runtimeConnection}</strong></p>
                <p style={settingsTextStyle}>Execution: <strong style={{ color: executionAvailable ? 'var(--green)' : 'var(--red)' }}>
                  {executionAvailable ? `${executionQueue.workerCount} durable workers ready` : 'unavailable'}
                </strong></p>
                <p style={settingsTextStyle}>Queue: {executionQueue.inflight} running · {executionQueue.pending} pending · {executionQueue.claimed} claimed</p>
                <p style={settingsTextStyle}>{workbenchReadOnly ? 'This browser surface is read-only.' : 'Setup commands use the same local runtime authorities as the CLI.'}</p>
                <ReadinessSettings
                  sessionId={sessionId}
                  onOpenModels={() => setSettingsTab('model')}
                  onOpenApps={() => openWorkbenchDestination({ view: 'apps' })}
                />
              </SettingsSection>
            </>
          )}

          {settingsTab === 'coding' && (
              <SettingsSection title="Coding model">
                {codingHealth ? (
                  <>
                    <div className="readiness-summary"><strong>{codingHealth.ready ? 'Ready for codebase work' : 'Needs setup'}</strong><span>{codingHealth.model || 'Choose a compatible coding model to continue.'}</span></div>
                    <form onSubmit={(event) => {
                      event.preventDefault()
                      const model = String(new FormData(event.currentTarget).get('codingModel') ?? '').trim()
                      if (!model) { setCodingHealthError('A coding model is required'); return }
                      setCodingSaving(true); setCodingHealthError(null)
                      void aiden.configureExternalCoding(model)
                        .then(setCodingHealth)
                        .catch((error) => setCodingHealthError(error instanceof Error ? error.message : 'Coding setup failed'))
                        .finally(() => setCodingSaving(false))
                    }} style={{ display: 'grid', gap: 7, marginTop: 10 }}>
                      <label style={settingsTextStyle}>Coding model
                        <input name="codingModel" defaultValue={codingHealth.model ?? ''} autoComplete="off" placeholder="Model ID" style={{ width: '100%', marginTop: 5, padding: 8, background: 'var(--bg2)', color: 'var(--text)', border: '1px solid var(--border)', borderRadius: 6 }} />
                      </label>
                      <ProductButton type="submit" variant="primary" disabled={codingSaving}>{codingSaving ? 'Checking…' : 'Choose coding model'}</ProductButton>
                    </form>
                    <details><summary>Advanced coding details</summary><p style={settingsTextStyle}>Provider: {codingHealth.provider} · Version: {codingHealth.version}</p><p style={settingsTextStyle}>Model check: {codingHealth.modelValidation.replace(/_/g, ' ')} · Authentication: {codingHealth.authenticationMode.replace(/_/g, ' ')}</p><p style={settingsTextStyle}>Isolation: {codingHealth.isolation} · Network is disabled by default.</p><p style={settingsTextStyle}>{codingHealth.reason}</p></details>
                  </>
                ) : <p style={settingsTextStyle}>{codingHealthError || 'Checking external coding health…'}</p>}
                {codingHealth && codingHealthError && <p role="alert" style={{ ...settingsTextStyle, color: 'var(--red)' }}>{codingHealthError}</p>}
              </SettingsSection>
          )}
          {settingsTab === 'profile'   && <UserProfileTab />}
          {settingsTab === 'api'       && <ApiKeysTab />}
          {settingsTab === 'custom'    && <CustomProvidersTab />}
          {settingsTab === 'knowledge' && <KnowledgeBaseTab />}
          {settingsTab === 'updates'   && <UpdatesTab />}

          {settingsTab === 'model' && (
            <SettingsSection title="AI & Models">
              <AIModelsSettings sessionId={modelSessionId} readOnly={workbenchReadOnly} />
            </SettingsSection>
          )}

          {settingsTab === 'conversation' && (
            <SettingsSection title="Conversation">
              <p style={settingsTextStyle}>These controls change only the current browser view. Durable Job, Attempt, Evidence and Proof records remain intact.</p>
              <div style={{ display: 'flex', gap: 8 }}>
                <button type="button" className="nav-btn" onClick={() => { startNewChat(); setSettingsOpen(false) }}>New Chat</button>
                <button type="button" className="nav-btn" onClick={() => { clearCurrentView(); setSettingsOpen(false) }}>Clear current view</button>
              </div>
              <p style={settingsTextStyle}>Use Export in the Workbench header for Markdown or JSON. Durable deletion is not exposed because no safe deletion authority is available.</p>
            </SettingsSection>
          )}

          {settingsTab === 'appearance' && (
            <SettingsSection title="Appearance">
              <p style={settingsTextStyle}>Appearance is a local Workbench preference and does not change durable runtime state.</p>
              <div className="appearance-options" role="group" aria-label="Appearance">
                {APPEARANCE_OPTIONS.map((option) => <button key={option.id} type="button" className={appearance === option.id ? 'is-selected' : ''} onClick={() => setAppearance(option.id)}><strong>{option.label}</strong><small>{option.detail}</small></button>)}
              </div>
              <div className="density-options" role="group" aria-label="Interface density"><span>Interface density</span><button type="button" className={density === 'comfortable' ? 'is-selected' : ''} onClick={() => setDensity('comfortable')}>Comfortable</button><button type="button" className={density === 'compact' ? 'is-selected' : ''} onClick={() => setDensity('compact')}>Compact</button></div>
            </SettingsSection>
          )}

          {settingsTab === 'sponsor' && (
            <SettingsSection title="Sponsor Aiden">
              <p style={settingsTextStyle}>Aiden is built independently. Support helps fund development, testing and infrastructure.</p>
              <button type="button" className="sponsor-button" onClick={() => openWorkbenchDestination({ view: 'sponsors' })}>Open Sponsors</button>
              <p style={settingsTextStyle}>Support opens the reviewed external payment page. Aiden never reads or stores payment details.</p>
            </SettingsSection>
          )}

          {settingsTab === 'usage' && (
            <SettingsSection title="Usage & Analytics">
              <UsageDashboard />
            </SettingsSection>
          )}

          {settingsTab === 'skills' && (
            <SettingsSection title="Skills Manager">
              <SkillsManager />
            </SettingsSection>
          )}

          {settingsTab === 'capabilities' && (
            <SettingsSection title="Capabilities">
              <CapabilitiesSettings />
              <details style={{ marginTop: 16 }}><summary>Installed extensions</summary><PluginsList /></details>
              <ProductButton onClick={() => openWorkbenchDestination({ settings: 'mcp' })}>Open MCP &amp; external agents</ProductButton>
            </SettingsSection>
          )}

          {settingsTab === 'apps' && (
            <SettingsSection title="Apps"><p style={settingsTextStyle}>Connect and manage the accounts Aiden can use when you ask.</p><ProductButton variant="primary" onClick={() => openWorkbenchDestination({ view: 'apps' })}>Open Apps</ProductButton></SettingsSection>
          )}

          {settingsTab === 'automations' && (
            <SettingsSection title="Automations"><p style={settingsTextStyle}>Create and manage reliable scheduled work.</p><ProductButton variant="primary" onClick={() => openWorkbenchDestination({ view: 'automations' })}>Open Automations</ProductButton></SettingsSection>
          )}

          {settingsTab === 'support' && (
            <SettingsSection title="Support & diagnostics">
              <p style={settingsTextStyle}>Run a local readiness check and create an allowlisted summary that excludes credentials, prompts, files and account data.</p>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                <ProductButton type="button" variant="primary" loading={diagnosticBusy} onClick={() => { void runDiagnostics() }}>Run diagnostics</ProductButton>
                <ProductButton type="button" variant="secondary" disabled={!diagnosticSummary} onClick={() => { void copyDiagnostics() }}><ProductIcon name="copy" size={15} /> {diagnosticCopied ? 'Copied' : 'Copy sanitized summary'}</ProductButton>
              </div>
              {diagnosticError ? <p role="alert" style={{ ...settingsTextStyle, color: 'var(--red)' }}>{diagnosticError}</p> : null}
              {diagnosticSummary ? <pre className="support-diagnostic-summary"><code>{diagnosticSummary}</code></pre> : null}
              <div className="support-links">
                <a href="https://github.com/taracodlabs/aiden" target="_blank" rel="noopener noreferrer">Documentation and source</a>
                <a href="https://github.com/taracodlabs/aiden/issues" target="_blank" rel="noopener noreferrer">Report a bug</a>
                <a href="mailto:contact@taracod.com">Contact support</a>
              </div>
            </SettingsSection>
          )}

          {settingsTab === 'channels' && <MessagingSetupPanel />}
          {settingsTab === 'account' && <AccountSetupPanel />}

          {settingsTab === 'mcp' && <SettingsSection title="MCP & external agents"><p style={settingsTextStyle}>Manage saved connections and review their available tools. Server access never bypasses normal tool approvals.</p><MCPView /></SettingsSection>}

          {settingsTab === 'security' && <SecurityScan />}

          {settingsTab === 'ide' && <IdeIntegration />}

          {settingsTab === 'pro' && (
            <SettingsSection title="Plan & Billing">
              <AccountSetupPanel showPlans />
              <details className="apps-provider-diagnostics">
              <summary>Legacy product access</summary>
              <div style={{ padding: '14px 16px', marginBottom: 14, border: '1px solid var(--border)', borderRadius: 8, background: 'var(--bg2)' }}>
                <div style={{ color: 'var(--muted2)', font: '11px var(--mono)', marginBottom: 6 }}>Current access</div>
                <strong style={{ color: 'var(--text)', fontSize: 14 }}>
                  {({ free: 'Aiden Free', active: 'Aiden Pro Beta · Active', payment_unverified: 'Payment not verified',
                    payment_needs_attention: 'Payment needs attention', grace: 'Aiden Pro Beta · Grace period',
                    cancelled: 'Cancelled · active until period end', expired: 'Aiden Pro Beta · Expired',
                    revoked: 'Aiden Pro Beta · Revoked', community: 'Aiden Free', unavailable: 'Access unavailable',
                    trial: 'Aiden Pro Beta · Trial' } as Record<string, string>)[licenseStatus.billing?.access ?? licenseStatus.entitlement.state]}
                </strong>
                {licenseStatus.billing?.periodEnd && <p style={settingsTextStyle}>Current period ends {new Date(licenseStatus.billing.periodEnd).toLocaleDateString()}</p>}
                {licenseStatus.deviceId && <p style={settingsTextStyle}>Device: {licenseStatus.deviceId}</p>}
                <p style={settingsTextStyle}>Content Studio: {licenseStatus.product.activeVersion ? `installed ${licenseStatus.product.activeVersion}` : 'not installed'}</p>
                {licenseStatus.product.previousVersion && <p style={settingsTextStyle}>Rollback available: {licenseStatus.product.previousVersion}</p>}
              </div>

              {!licenseStatus.deviceId && <div style={{ display: 'grid', gap: 8, marginBottom: 12 }}>
                <input value={licenseKey} onChange={(event) => setLicenseKey(event.target.value.trim())}
                  placeholder="One-use activation code" autoComplete="off" spellCheck={false}
                  style={{ width: '100%', boxSizing: 'border-box', padding: '9px 11px', border: '1px solid var(--border2)', borderRadius: 6, background: 'var(--bg3)', color: 'var(--text)', font: '12px var(--mono)' }} />
                <button type="button" className="nav-btn" disabled={activatingKey || !licenseKey}
                  onClick={() => { void validateKey(licenseKey) }}>{activatingKey ? 'Activating…' : 'Activate this device'}</button>
              </div>}

              {licenseMsg && <p role="status" style={{ ...settingsTextStyle, color: licenseMsg.type === 'success' ? 'var(--green)' : 'var(--red)' }}>{licenseMsg.text}</p>}
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                <button type="button" className="nav-btn" disabled={!licenseStatus.deviceId}
                  onClick={() => { void refreshCommercialStatus().then((result) => setLicenseMsg(result.success
                    ? { type: 'success', text: 'Access refreshed from verified billing state.' }
                    : { type: 'error', text: result.error ?? 'Access could not be refreshed.' })) }}>Refresh access</button>
                {licenseStatus.accountUrl && <a className="nav-btn" href={licenseStatus.accountUrl} target="_blank" rel="noopener noreferrer"
                  style={{ textDecoration: 'none' }}>Manage subscription &amp; devices</a>}
              </div>
              </details>
            </SettingsSection>
          )}

          {settingsTab === 'guide' && (
            <div style={{ fontFamily: 'var(--mono)', fontSize: 12, color: 'var(--muted2)', lineHeight: 1.8 }}>
              <SettingsSection title="Quick Start">
                <ol style={{ paddingLeft: 16, color: 'var(--muted2)' }}>
                  <li>Start Aiden and open Workbench.</li>
                  <li>Open <code style={codeStyle}>http://localhost:3000</code></li>
                  <li>Add an API key in Settings → API Keys (Groq is free)</li>
                  <li>Ask Aiden anything in the chat</li>
                  <li>Click + to upload files to your knowledge base</li>
                </ol>
              </SettingsSection>
              <SettingsSection title="Tips">
                <ul style={{ paddingLeft: 16 }}>
                  <li>Be specific: "research X and save a detailed report to Desktop"</li>
                  <li>For web search: "search for X and give me the top 5 results"</li>
                  <li>For stocks: "show me NSE top gainers today"</li>
                </ul>
              </SettingsSection>
              <SettingsSection title="Keyboard Shortcuts">
                {[['Ctrl+K', 'New chat'], ['Ctrl+P', 'Toggle Power Mode'], ['Escape', 'Close settings'], ['Enter', 'Send message'], ['Shift+Enter', 'New line']].map(([key, desc]) => (
                  <div key={key} style={{ display: 'flex', gap: 16, marginBottom: 6 }}>
                    <code style={{ ...codeStyle, minWidth: 100 }}>{key}</code>
                    <span>{desc}</span>
                  </div>
                ))}
              </SettingsSection>
            </div>
          )}

          {settingsTab === 'setup' && (
            <div style={{ fontFamily: 'var(--mono)', fontSize: 12, color: 'var(--muted2)', lineHeight: 1.8 }}>
              <SettingsSection title="Prerequisites">
                <ul style={{ paddingLeft: 16 }}>
                  <li>Node.js 18+</li>
                  <li>Ollama (local models) — <a href="https://ollama.com" target="_blank" rel="noopener" style={{ color: 'var(--orange)' }}>ollama.com</a></li>
                  <li>Windows 10/11</li>
                </ul>
              </SettingsSection>
              <SettingsSection title="Recommended Models (GTX 1060 6GB)">
                {[['Chat', 'mistral:7b or qwen2.5:7b'], ['Code', 'qwen2.5-coder:7b'], ['Vision', 'llava:7b'], ['Embedding', 'nomic-embed-text']].map(([type, model]) => (
                  <div key={type} style={{ display: 'flex', gap: 16, marginBottom: 6 }}>
                    <span style={{ minWidth: 80, color: 'var(--muted)' }}>{type}</span>
                    <code style={codeStyle}>{model}</code>
                  </div>
                ))}
              </SettingsSection>
              <SettingsSection title="Voice Setup (Optional)">
                <div style={{ fontFamily: 'var(--mono)', fontSize: 11, color: 'var(--muted2)', lineHeight: 1.8 }}>
                  <div style={{ marginBottom: 8, color: 'var(--muted3)' }}>Voice input requires Python + faster-whisper:</div>
                  <code style={codeStyle}>pip install faster-whisper</code>
                  <div style={{ marginTop: 12, marginBottom: 8, color: 'var(--muted3)' }}>Voice output (edge-tts) — natural Aria voice:</div>
                  <code style={codeStyle}>pip install edge-tts</code>
                  <div style={{ marginTop: 12, padding: '8px 10px', background: 'var(--bg2)', borderRadius: 6, border: '1px solid var(--border)' }}>
                    <div style={{ color: 'var(--muted)' }}>Once installed, restart Aiden. Voice controls appear automatically in chat.</div>
                    <div style={{ marginTop: 6, color: 'var(--muted)' }}>Without edge-tts, Windows SAPI (built-in) is used as fallback.</div>
                  </div>
                </div>
              </SettingsSection>
              <SettingsSection title="Web Search Setup (Optional)">
                <div style={{ fontFamily: 'var(--mono)', fontSize: 11, color: 'var(--muted2)', lineHeight: 1.8 }}>
                  <div style={{ marginBottom: 8, color: 'var(--muted3)' }}>SearxNG gives unlimited self-hosted search (requires Docker):</div>
                  <code style={codeStyle}>.\scripts\start-searxng.ps1</code>
                  <div style={{ marginTop: 10, marginBottom: 8, color: 'var(--muted3)' }}>Or add a Brave Search API key to .env for a free fallback:</div>
                  <code style={codeStyle}>BRAVE_SEARCH_API_KEY=your_key</code>
                </div>
              </SettingsSection>
            </div>
          )}

          {settingsTab === 'privacy' && (
            <div style={{ fontSize: 13, color: 'var(--muted2)', lineHeight: 1.7 }}>
              <LearningSettingsTab />
              <SettingsSection title="Privacy">
                <p style={settingsTextStyle}>Aiden stores durable work, settings and local artifacts in the runtime you control.</p>
                <p style={settingsTextStyle}>Configured providers and connected services receive only the data needed for the action you request.</p>
                <p style={settingsTextStyle}>Approval, Evidence and Proof remain visible so consequential work can be reviewed.</p>
                <details><summary>Advanced data details</summary><p style={settingsTextStyle}>The exact data sent depends on the provider, tool or connected App you choose. Review their policies before connecting sensitive accounts.</p></details>
                <p style={settingsTextStyle}>Contact: <a href="mailto:contact@taracod.com" style={{ color: 'var(--orange)' }}>contact@taracod.com</a></p>
              </SettingsSection>
            </div>
          )}

          {settingsTab === 'legal' && (
            <div style={{ fontSize: 13, color: 'var(--muted2)', lineHeight: 1.7 }}>
              <SettingsSection title="License">
                <div style={{ background: 'var(--bg2)', border: '1px solid var(--border)', borderRadius: 8, padding: 16, marginBottom: 16 }}>
                  <div style={{ fontSize: 14, color: 'var(--text)', fontWeight: 650, marginBottom: 8 }}>Aiden</div>
                  <div>Licensed under AGPL-3.0-only.</div>
                  <div>Copyright © Shiva Deore and contributors.</div>
                </div>
                <p style={{ ...settingsTextStyle, color: 'var(--orange)' }}>Legal review is required before commercial distribution.</p>
                <p style={settingsTextStyle}>
                  <a href="mailto:contact@taracod.com" style={{ color: 'var(--orange)' }}>contact@taracod.com</a>
                  {' · '}
                  <a href="https://taracod.com" target="_blank" rel="noopener" style={{ color: 'var(--orange)' }}>taracod.com</a>
                </p>
              </SettingsSection>
            </div>
          )}

          {settingsTab === 'about' && (
            <div>
              <div style={{ textAlign: 'center', padding: '24px 0 16px', borderBottom: '1px solid var(--border)', marginBottom: 20 }}>
                <div style={{
                  width: 48, height: 48, borderRadius: 10, background: 'var(--orange)',
                  display: 'flex', alignItems: 'center', justifyContent: 'center',
                  fontSize: 18, fontWeight: 800, color: '#000', margin: '0 auto 12px',
                  fontFamily: 'var(--sans)',
                }}>A</div>
                <div style={{ fontFamily: 'var(--sans)', fontSize: 18, fontWeight: 700, color: 'var(--text)' }}>Aiden {runtimeEdition === 'community' ? 'Community' : runtimeEdition === 'pro' ? 'Pro' : runtimeEdition === 'team' ? 'Team' : 'Enterprise'}</div>
                <div style={{ fontFamily: 'var(--mono)', fontSize: 11, color: 'var(--muted)', marginTop: 4 }}>Workbench · runtime compatibility v{runtimeVersion}</div>
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {[
                  { label: 'Aiden website', href: 'https://aiden.taracod.com' },
                  { label: 'Documentation and source', href: 'https://github.com/taracodlabs/aiden' },
                  { label: 'Report a bug', href: 'https://github.com/taracodlabs/aiden/issues' },
                  { label: 'Contact support', href: 'mailto:contact@taracod.com' },
                ].map(link => (
                  <a key={link.label} href={link.href} target="_blank" rel="noopener" style={{
                    display: 'block', padding: '10px 14px', borderRadius: 6,
                    background: 'var(--bg2)', border: '1px solid var(--border)',
                    color: 'var(--muted2)', fontFamily: 'var(--mono)', fontSize: 12,
                    textDecoration: 'none', transition: 'all 0.15s',
                  }}>{link.label} →</a>
                ))}
              </div>
            </div>
          )}

          {settingsTab === 'danger' && (
            <div>
              <div style={{ background: 'rgba(239,68,68,0.05)', border: '1px solid rgba(239,68,68,0.2)', borderRadius: 8, padding: 16, marginBottom: 20 }}>
                <div style={{ fontSize: 12, color: 'var(--red)', fontFamily: 'var(--mono)', marginBottom: 4 }}>⚠️ Danger Zone</div>
                <div style={{ fontSize: 11, color: 'var(--muted)', fontFamily: 'var(--mono)' }}>These actions cannot be undone.</div>
              </div>
              {[
                {
                  label: 'Clear conversation history',
                  desc:  'Removes all saved conversations from disk and memory',
                  action: async () => {
                    await fetch('/api/conversations/clear', { method: 'POST' }).catch(() => {})
                    setConversations([])
                    localStorage.removeItem('devos_conversations')
                    setMessages([])
                  },
                },
                {
                  label: 'Clear all memory',
                  desc:  'Wipes conversation memory and semantic memory index',
                  action: async () => {
                    await fetch('/api/memory/clear', { method: 'POST' }).catch(() => {})
                  },
                },
                {
                  label: 'Clear knowledge base',
                  desc:  'Removes all clipped knowledge files',
                  action: async () => {
                    await fetch('/api/knowledge/clear', { method: 'POST' }).catch(() => {})
                  },
                },
              ].map(item => (
                <div key={item.label} style={{ marginBottom: 8 }}>
                  <button onClick={async () => {
                    if (window.confirm(`Are you sure? This cannot be undone.\n\n${item.label}`)) {
                      await item.action()
                      alert(`✓ ${item.label} — done.`)
                    }
                  }} style={{
                    width: '100%', padding: '10px 14px',
                    background: 'transparent', border: '1px solid rgba(239,68,68,0.3)',
                    borderRadius: 6, color: 'var(--red)', fontFamily: 'var(--mono)',
                    fontSize: 12, cursor: 'pointer', textAlign: 'left', transition: 'all 0.15s',
                  }}>{item.label}</button>
                  <div style={{ fontSize: 10, color: 'var(--muted)', fontFamily: 'var(--mono)', marginTop: 3, paddingLeft: 2 }}>{item.desc}</div>
                </div>
              ))}
            </div>
          )}

          {settingsTab === 'debug' && <DebugPanel />}
        </div>
        </div>
    </dialog>
  )
}

// ── Main component ────────────────────────────────────────────

export default function Home() {

  const [runtimeVersion, setRuntimeVersion] = useState('unknown')
  const [runtimeEdition, setRuntimeEdition] = useState<'community' | 'pro' | 'team' | 'enterprise'>('community')

  // ── Onboarding ──────────────────────────────────────────────
  const [onboardingDone, setOnboardingDone] = useState<boolean | null>(null)
  const [onboardingVisible, setOnboardingVisible] = useState(true)

  useEffect(() => {
    let current = true
    let stored: string | null = null
    try { stored = window.localStorage.getItem('aiden:first-run:v1') } catch { /* Continue without browser persistence. */ }
    void aiden.listSessions().then((sessions) => {
      if (!current) return
      const resolved = resolveWorkbenchOnboarding(stored, sessions.length)
      if (resolved.persist) { try { window.localStorage.setItem('aiden:first-run:v1', 'complete') } catch { /* Continue without browser persistence. */ } }
      setOnboardingDone(resolved.done)
      if (resolved.done) setOnboardingVisible(false)
    }).catch(() => {
      if (current) setOnboardingDone(stored === 'complete')
    })
    return () => { current = false }
  }, [])

  // ── Load active model label for header ───────────────────────
  // ── Auto-update banner wiring ────────────────────────────────
  useEffect(() => {
    // Electron: listen via IPC (aidenUpdater from preload)
    const updater = typeof window !== 'undefined' ? (window as any).aidenUpdater : null
    if (updater) {
      updater.onUpdateAvailable((data: any) => {
        if (data?.version) setUpdateBanner({ version: data.version, url: '' })
      })
      return // IPC handles everything — no polling needed
    }

    // The browser bridge advertises Updates as unavailable instead of polling
    // a retired service. Electron continues to own its updater lifecycle.
  }, [])

  // ── UI Mode ─────────────────────────────────────────────────
  const [uiMode,         setUIMode]         = useState<UIMode>('focus')
  const [historyOpen,    setHistoryOpen]    = useState(true)
  const [liveViewOpen,   setLiveViewOpen]   = useState(false)
  const [activityOpen,   setActivityOpen]   = useState(false)
  const [settingsOpen,   setSettingsOpen]   = useState(false)
  const [settingsTab,    setSettingsTab]    = useState('runtime')
  const [appearance,     setAppearance]     = useState<WorkbenchAppearance>('system')
  const [density,        setDensity]        = useState<WorkbenchDensity>('comfortable')
  const [isExecuting,    setIsExecuting]    = useState(false)
  const [isStreaming,    setIsStreaming]    = useState(false)
  const [thinking,       setThinking]       = useState<{ stage: string; message: string; tool?: string } | null>(null)
  const [budget,         setBudget]         = useState<{ current: number; max: number; remaining: number } | null>(null)
  const [activeModel,    setActiveModel]    = useState<string>('')
  const [activeProvider, setActiveProvider] = useState<string>('')
  const [runtimeConnection, setRuntimeConnection] = useState<'connected' | 'reconnecting' | 'unavailable'>('unavailable')
  const [executionAvailable, setExecutionAvailable] = useState(false)
  const [executionQueue, setExecutionQueue] = useState({ pending: 0, claimed: 0, inflight: 0, workerCount: 0 })
  const [workbenchReadOnly, setWorkbenchReadOnly] = useState(true)
  const [presence, setPresence] = useState<aiden.WorkbenchPresenceSnapshot | null>(null)
  const [presenceBriefing, setPresenceBriefing] = useState<aiden.WorkbenchPresenceBriefing | null>(null)
  const refreshPresence = useCallback(async () => {
    const snapshot = await aiden.loadPresenceSnapshot()
    setPresence(snapshot)
  }, [])

  useEffect(() => {
    const narrow = window.matchMedia('(max-width: 620px)')
    const closePermanentSidebar = (event: MediaQueryListEvent | MediaQueryList) => {
      if (event.matches) setHistoryOpen(false)
    }
    closePermanentSidebar(narrow)
    narrow.addEventListener('change', closePermanentSidebar)
    return () => narrow.removeEventListener('change', closePermanentSidebar)
  }, [])

  // ── Messages / conversations ────────────────────────────────
  const [messages,       setMessages]       = useState<Message[]>([])
  const [conversations,  setConversations]  = useState<Conversation[]>([])
  const [conversationsHydrated, setConversationsHydrated] = useState(false)
  const conversationsRef = useRef<Conversation[]>([])
  const [currentConvId,  setCurrentConvId]  = useState<string>('')
  const continuation = useTaskContinuation(currentConvId)
  const { mode: execMode, setMode: setExecMode } = continuation
  const { input, setInput, attachments, setAttachments } = continuation

  // ── Activity / screenshot ───────────────────────────────────
  const [activityLogs,   setActivityLogs]   = useState<ActivityLog[]>([])
  const [liveActivity,   setLiveActivity]   = useState<LiveActivityItem[]>([])
  const liveActivityByJobRef = useRef(new Map<string, LiveActivityItem[]>())
  const [runProjection,  setRunProjection]  = useState<aiden.WorkbenchRunProjection | null>(null)
  const [runArtifacts,   setRunArtifacts]   = useState<aiden.WorkbenchArtifact[]>([])
  const [capabilities,   setCapabilities]   = useState<aiden.WorkbenchCapabilities | null>(null)
  const [browserSession, setBrowserSession] = useState<aiden.WorkbenchBrowserSession | null>(null)
  const [liveExecution, setLiveExecution] = useState<aiden.WorkbenchLiveExecutionProjection | null>(null)
  const [liveExecutionSelection, setLiveExecutionSelection] = useState<LiveExecutionSelection>({
    selectedSurfaceId: null, pinnedSurfaceId: null, autoFollow: true,
  })
  const liveExecutionCollapsedKeyRef = useRef<string | null>(null)
  const liveExecutionIdentityKeyRef = useRef<string | null>(null)
  const [projectionRevision, setProjectionRevision] = useState(0)
  const recordLiveActivity = useCallback((jobId: string, activity: LiveActivityItem, foreground: boolean) => {
    const next = mergeLiveActivity(liveActivityByJobRef.current.get(jobId) ?? [], activity)
    liveActivityByJobRef.current.set(jobId, next)
    if (foreground) setLiveActivity(next)
  }, [])
  const [screenshot,     setScreenshot]     = useState<string | null>(null)
  // ── Main view (chat | activity) + the run currently attached to the chat ──
  const [mainView,       setMainView]       = useState<MainView>('chat')
  const openWorkbenchDestination = useCallback((destination: WorkbenchDestination) => {
    if ('settings' in destination && destination.settings) {
      setSettingsTab(destination.settings)
      setSettingsOpen(true)
    } else {
      setSettingsOpen(false)
    }
    if ('view' in destination && destination.view) setMainView(destination.view)
    setOnboardingVisible(false)
    if (typeof window !== 'undefined') {
      const next = applyWorkbenchDestination(window.location.href, destination)
      window.history.pushState(window.history.state, '', next)
    }
  }, [])
  useEffect(() => {
    const destination = parseWorkbenchDestination(window.location.search)
    if ('settings' in destination && destination.settings) {
      setSettingsTab(destination.settings)
      setSettingsOpen(true)
      setOnboardingVisible(false)
    }
    if ('view' in destination && destination.view) {
      setMainView(destination.view)
      setSettingsOpen(false)
      setOnboardingVisible(false)
    }
  }, [])
  const activeRunIdRef = useRef<number | null>(null)
  const activeRunFollowAbortRef = useRef<AbortController | null>(null)
  const activeRunFollowControllersRef = useRef<Set<AbortController>>(new Set())
  const [activeJobId, setActiveJobId] = useState<string | null>(null)
  const [activeAttemptId, setActiveAttemptId] = useState<string | null>(null)
  const [activeRunId, setActiveRunId] = useState<number | null>(null)
  const workbenchControllerRef = useRef(new WorkbenchController())
  const [controllerRevision, setControllerRevision] = useState(0)
  const selectedContext = workbenchControllerRef.current.snapshot().selected
  const publishController = useCallback(() => setControllerRevision((value) => value + 1), [])
  const selectContext = useCallback((selection: WorkbenchSelection, replace = false) => {
    workbenchControllerRef.current.select(selection)
    publishController()
    if (typeof window !== 'undefined') {
      const next = selectionToSearch(selection)
      const destination = replace ? parseWorkbenchDestination(window.location.search) : {}
      if (!('view' in destination) && !('settings' in destination)) setMainView('chat')
      const url = applyWorkbenchSelection(window.location.href, next, replace)
      if (replace) window.history.replaceState(window.history.state, '', url)
      else window.history.pushState(window.history.state, '', url)
    }
  }, [publishController])
  const syncForegroundLifecycle = useCallback((jobId: string | null) => {
    const projected = jobId === null
      ? undefined
      : workbenchControllerRef.current.active().find((job) => job.jobId === jobId)
    const active = projected && isForegroundExecutionStatus(projected.status) ? projected : undefined
    setIsExecuting(Boolean(active))
    setIsStreaming(Boolean(active))
    setThinking(active ? {
      stage: active.status,
      message: active.statusDetail || active.status.replace(/_/g, ' '),
    } : null)
    if (!active) setBudget(null)
  }, [])
  useEffect(() => {
    let current = true
    const refreshActiveJobs = async () => {
      const bootstrap = await aiden.loadWorkbenchBootstrap()
      if (!current) return
      setRuntimeVersion(bootstrap.runtime.version)
      setRuntimeEdition(bootstrap.runtime.edition)
      setActiveProvider(bootstrap.provider.displayName || bootstrap.provider.id || '')
      setActiveModel(bootstrap.model.displayName || bootstrap.model.id || '')
      setRuntimeConnection(bootstrap.connection)
      setExecutionAvailable(bootstrap.execution.available)
      setExecutionQueue({
        pending: bootstrap.execution.pending,
        claimed: bootstrap.execution.claimed,
        inflight: bootstrap.execution.inflight,
        workerCount: bootstrap.execution.workerCount,
      })
      setWorkbenchReadOnly(bootstrap.readOnly)
      workbenchControllerRef.current.reconcileActive(bootstrap.activeJobs.map((job) => ({
          sessionId: job.sessionId,
          jobId: job.jobId,
          attemptId: job.attemptId,
          runId: job.runId,
          status: normalizeActiveJobStatus(job.status),
          title: job.title,
          statusDetail: job.statusDetail,
          updatedAt: job.updatedAt,
      })))
      const selectedJobId = workbenchControllerRef.current.snapshot().selected.jobId
      if (selectedJobId) syncForegroundLifecycle(selectedJobId)
      publishController()
    }
    void refreshActiveJobs().catch(() => { /* the bridge may be read-only or temporarily unavailable */ })
    const timer = window.setInterval(() => {
      void refreshActiveJobs().catch(() => { /* keep the last authoritative snapshot on transient failure */ })
    }, 5_000)
    return () => { current = false; window.clearInterval(timer) }
  }, [publishController, syncForegroundLifecycle])
  useEffect(() => {
    let current = true
    const refresh = async () => {
      const snapshot = await aiden.loadPresenceSnapshot()
      if (current) setPresence(snapshot)
    }
    void refresh().catch(() => { /* Presence projection failure never changes Job or composer truth. */ })
    const timer = window.setInterval(() => {
      void refresh().catch(() => { /* retain the last durable attention projection */ })
    }, 5_000)
    let briefingId = window.sessionStorage.getItem('aiden.presence.briefing.v1')
    if (!briefingId) {
      briefingId = `workbench-start:${Date.now()}:${Math.random().toString(36).slice(2, 10)}`
      window.sessionStorage.setItem('aiden.presence.briefing.v1', briefingId)
    }
    void aiden.loadPresenceBriefing(briefingId)
      .then((briefing) => { if (current) setPresenceBriefing(briefing) })
      .catch(() => { /* the normal snapshot remains available if briefing projection fails */ })
    return () => { current = false; window.clearInterval(timer) }
  }, [])
  useEffect(() => {
    let current = true
    void aiden.loadWorkbenchCapabilities()
      .then((next) => { if (current) setCapabilities(next) })
      .catch(() => { if (current) setCapabilities({ modelSwitch: { available: false, reason: 'Managed by the Aiden runtime.' }, skills: [], plugins: [] }) })
    return () => { current = false }
  }, [])
  useEffect(() => {
    if (typeof window === 'undefined') return
    const saved = window.localStorage.getItem('aiden.workbench.sidebar.v1')
    if (saved === 'closed') setHistoryOpen(false)
    if (window.matchMedia('(max-width: 980px)').matches) setHistoryOpen(false)
  }, [])
  useEffect(() => {
    if (typeof window !== 'undefined') {
      window.localStorage.setItem('aiden.workbench.sidebar.v1', historyOpen ? 'open' : 'closed')
    }
  }, [historyOpen])
  useEffect(() => {
    if (typeof window === 'undefined') return
    setAppearance(normalizeAppearance(window.localStorage.getItem('aiden.workbench.appearance.v1')))
    setDensity(normalizeDensity(window.localStorage.getItem('aiden.workbench.density.v1')))
  }, [])
  useEffect(() => {
    if (typeof document === 'undefined' || typeof window === 'undefined') return
    document.documentElement.dataset.appearance = appearance
    window.localStorage.setItem('aiden.workbench.appearance.v1', appearance)
  }, [appearance])
  useEffect(() => {
    if (typeof document === 'undefined' || typeof window === 'undefined') return
    document.documentElement.dataset.density = density
    window.localStorage.setItem('aiden.workbench.density.v1', density)
  }, [density])
  useEffect(() => {
    if (typeof window === 'undefined') return
    const narrow = window.matchMedia('(max-width: 980px)')
    const collapse = (event: MediaQueryListEvent) => { if (event.matches) setHistoryOpen(false) }
    narrow.addEventListener('change', collapse)
    return () => narrow.removeEventListener('change', collapse)
  }, [])
  useEffect(() => {
    let current = true
    if (!activeJobId || !activeAttemptId || activeRunId === null) {
      setRunProjection(null)
      setRunArtifacts([])
      return () => { current = false }
    }
    const refresh = async () => {
      const [projection, artifacts] = await Promise.all([
        aiden.loadRunProjection(activeJobId, activeAttemptId, activeRunId),
        aiden.listArtifacts(activeRunId),
      ])
      if (!current) return
      setRunProjection(projection)
      setRunArtifacts(artifacts)
    }
    void refresh().catch(() => { /* live events remain available during transient projection failure */ })
    const timer = runProjection?.receipt.terminal ? null : window.setInterval(() => {
      void refresh().catch(() => { /* keep the last exact durable projection */ })
    }, 1_000)
    return () => { current = false; if (timer !== null) window.clearInterval(timer) }
  }, [activeJobId, activeAttemptId, activeRunId, projectionRevision, runProjection?.receipt.terminal])
  useEffect(() => {
    if (!runProjection?.receipt.terminal) return
    if (
      runProjection.identity.jobId !== activeJobId
      || runProjection.identity.attemptId !== activeAttemptId
      || runProjection.identity.runId !== activeRunId
    ) return
    const recovered = completedRunMessages(runProjection, Date.now()) as Message[]
    if (recovered.length === 0) return
    setMessages((current) => current.length > 0 ? current : recovered)
    setConversations((current) => current.map((conversation) => {
      const exact = conversation.jobId === activeJobId
        && conversation.attemptId === activeAttemptId
        && conversation.runId === activeRunId
      return exact && conversation.messages.length === 0
        ? { ...conversation, messages: recovered }
        : conversation
    }))
  }, [activeAttemptId, activeJobId, activeRunId, runProjection])
  useEffect(() => {
    let current = true
    const generation = runProjection?.identity.generation
    if (!activeJobId || !activeAttemptId || activeRunId === null || generation === undefined) {
      setLiveExecution(null)
      setLiveExecutionSelection({ selectedSurfaceId: null, pinnedSurfaceId: null, autoFollow: true })
      liveExecutionCollapsedKeyRef.current = null
      liveExecutionIdentityKeyRef.current = null
      return () => { current = false }
    }
    setLiveExecution((visible) => visible
      && visible.job.jobId === activeJobId
      && visible.job.attemptId === activeAttemptId
      && visible.job.generation === generation
      && visible.job.runId === activeRunId
      ? visible
      : null)
    const refresh = async () => {
      const next = await aiden.loadLiveExecution({
        jobId: activeJobId, attemptId: activeAttemptId, generation, runId: activeRunId,
      })
      if (!current || !next) return
      const identityKey = `${next.job.jobId}:${next.job.attemptId}:${next.job.generation}:${next.job.runId}`
      if (liveExecutionIdentityKeyRef.current !== identityKey) {
        liveExecutionIdentityKeyRef.current = identityKey
        liveExecutionCollapsedKeyRef.current = null
      }
      setLiveExecution(next)
      const attention = next.surfaces.find((surface) => surface.kind === 'app_action' && surface.status === 'waiting')?.surfaceId ?? null
      setLiveExecutionSelection((selection) => chooseLiveExecutionSurface(
        next.surfaces,
        selection,
        next.activeSurface?.surfaceId ?? null,
        attention,
      ))
      const autoOpenSurfaceId = next.activeSurface?.surfaceId ?? next.surfaces[0]?.surfaceId ?? null
      if (shouldAutoOpenLiveExecution(next.job, next.job.terminal, autoOpenSurfaceId, liveExecutionCollapsedKeyRef.current)) {
        setLiveViewOpen(true)
      }
    }
    void refresh().catch(() => { /* observer failure never changes Job truth */ })
    const timer = window.setInterval(() => {
      void refresh().catch(() => { /* retain last bounded observer snapshot */ })
    }, runProjection?.receipt.terminal ? 2_000 : 500)
    return () => { current = false; window.clearInterval(timer) }
  }, [activeJobId, activeAttemptId, activeRunId, runProjection?.identity.generation, runProjection?.receipt.terminal])
  useEffect(() => {
    let current = true
    if (!activeJobId) {
      setBrowserSession(null)
      return () => { current = false }
    }
    const refresh = async () => {
      const next = await aiden.loadBrowserSession(activeJobId)
      if (current) setBrowserSession(next)
    }
    void refresh().catch(() => { if (current) setBrowserSession(null) })
    const timer = window.setInterval(() => { void refresh().catch(() => { /* keep last durable state */ }) }, 1_000)
    return () => { current = false; window.clearInterval(timer) }
  }, [activeJobId])
  const controlBrowser = useCallback(async (action: 'take' | 'return' | 'clear') => {
    if (!activeJobId) return
    const next = await aiden.controlBrowserSession(activeJobId, action)
    setBrowserSession(next)
  }, [activeJobId])
  const selectLiveExecutionSurface = useCallback((surfaceId: string) => {
    setLiveExecutionSelection((selection) => ({
      ...selection, selectedSurfaceId: surfaceId, autoFollow: false, attentionSurfaceId: null,
    }))
    setLiveViewOpen(true)
  }, [])
  const toggleLiveExecutionPin = useCallback(() => {
    setLiveExecutionSelection((selection) => {
      const pinned = selection.pinnedSurfaceId === selection.selectedSurfaceId ? null : selection.selectedSurfaceId
      return { ...selection, pinnedSurfaceId: pinned, autoFollow: pinned === null }
    })
  }, [])
  const collapseLiveExecution = useCallback(() => {
    if (liveExecution) {
      const autoOpenSurfaceId = liveExecution.activeSurface?.surfaceId ?? liveExecution.surfaces[0]?.surfaceId ?? null
      liveExecutionCollapsedKeyRef.current = liveExecutionAutoOpenKey(liveExecution.job, autoOpenSurfaceId)
    }
    setLiveViewOpen(false)
  }, [liveExecution])
  const reopenLiveExecution = useCallback(() => {
    liveExecutionCollapsedKeyRef.current = null
    setLiveViewOpen(true)
  }, [])
  useEffect(() => {
    if (typeof window === 'undefined') return
    const onPopState = () => {
      const selection = selectionFromSearch(window.location.search)
      const destination = parseWorkbenchDestination(window.location.search)
      if ('settings' in destination && destination.settings) {
        setSettingsTab(destination.settings)
        setSettingsOpen(true)
      } else if ('view' in destination && destination.view) {
        setMainView(destination.view)
        setSettingsOpen(false)
      } else {
        setMainView('chat')
        setSettingsOpen(false)
      }
      const conversation = conversations.find((item) =>
        (selection.jobId && item.jobId === selection.jobId)
        || (selection.sessionId && (item.id === selection.sessionId || item.sessionId === selection.sessionId)))
      selectContext(selection, true)
      setCurrentConvId(conversation?.id || selection.sessionId || '')
      if (conversation) setMessages(conversation.messages)
      else if (!selection.jobId) setMessages([])
      setLiveActivity(selection.jobId ? (liveActivityByJobRef.current.get(selection.jobId) ?? []) : [])
      setActiveJobId(selection.jobId)
      setActiveAttemptId(selection.attemptId)
      setActiveRunId(selection.runId)
      activeRunIdRef.current = selection.runId
      syncForegroundLifecycle(selection.jobId)
    }
    onPopState()
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [conversations, selectContext, syncForegroundLifecycle])
  useEffect(() => {
    if (!conversationsHydrated) return
    let restored = aiden.restoreRunHandle()
    if (!restored) return
    const controller = new AbortController()
    let restorationSelectionGeneration = workbenchControllerRef.current.snapshot().selectionGeneration
    const restorationStillOwnsSelection = () => !controller.signal.aborted
      && workbenchControllerRef.current.isCurrent(restorationSelectionGeneration)
    const replay = { admission: restored.admission, lastEventId: 0 }
    const recoveredMessageId = `recovered_${restored.admission.attemptId}`
    let restoredSessionId: string | null = null
    let fullReply = ''
    const nowTime = () => new Date().toLocaleTimeString('en', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' })
    const settle = () => {
      if (activeRunFollowAbortRef.current === controller) activeRunFollowAbortRef.current = null
      activeRunFollowControllersRef.current.delete(controller)
      setThinking(null); setBudget(null); setIsExecuting(false); setIsStreaming(false)
    }
    const startReplay = () => {
      if (!restorationStillOwnsSelection()) return
      activeRunIdRef.current = restored.admission.runId
      workbenchControllerRef.current.register(restored.admission, restoredSessionId)
      publishController()
      setActiveJobId(restored.admission.jobId)
      setActiveAttemptId(restored.admission.attemptId)
      setActiveRunId(restored.admission.runId)
      activeRunFollowAbortRef.current = controller
       activeRunFollowControllersRef.current.add(controller)
      setIsExecuting(true)
      setIsStreaming(true)
      setThinking({ stage: 'reconnecting', message: 'Reconnecting…' })
      void aiden.followRun(replay, {
      onConnectionState: (state) => {
        if (!restorationStillOwnsSelection()) return
        if (state === 'terminal') return
        setThinking({ stage: state, message: state === 'connected' ? 'Restoring durable activity…' : `${state}…` })
      },
      onReattached: (admission) => {
        if (!restorationStillOwnsSelection()) return
        restored = { admission, lastEventId: 0 }
        const sessionId = workbenchControllerRef.current.snapshot().selected.sessionId
        setActiveJobId(admission.jobId)
        setActiveAttemptId(admission.attemptId)
        setActiveRunId(admission.runId)
        activeRunIdRef.current = admission.runId
        selectContext({
          sessionId,
          jobId: admission.jobId,
          attemptId: admission.attemptId,
          runId: admission.runId,
        }, true)
        restorationSelectionGeneration = workbenchControllerRef.current.snapshot().selectionGeneration
      },
      onThinking: (stage, message) => {
        if (!restorationStillOwnsSelection()) return
        setThinking({ stage, message })
      },
      onReply: (chunk) => {
        if (!restorationStillOwnsSelection()) return
        setThinking(null)
        fullReply += chunk
        setMessages((prev) => {
          const recovered = prev.some((message) => message.id === recoveredMessageId)
          const next: Message = { id: recoveredMessageId, role: 'assistant', content: fullReply, timestamp: Date.now(), isStreaming: true }
          return recovered ? prev.map((message) => message.id === recoveredMessageId ? next : message) : [...prev, next]
        })
      },
      onReplySnapshot: (content) => {
        if (!restorationStillOwnsSelection()) return
        setThinking(null)
        fullReply = content
        setMessages((prev) => {
          const recovered = prev.some((message) => message.id === recoveredMessageId)
          const next: Message = { id: recoveredMessageId, role: 'assistant', content, timestamp: Date.now(), isStreaming: true }
          return recovered ? prev.map((message) => message.id === recoveredMessageId ? next : message) : [...prev, next]
        })
      },
      onActivity: (activity) => {
        if (!restorationStillOwnsSelection()) return
        recordLiveActivity(restored.admission.jobId, activity, true)
        const style: ActivityLog['style'] = activity.status === 'ok'
          ? 'ok' : (activity.status === 'failed' || activity.status === 'warn') ? 'err' : 'active'
        const icon = activity.kind === 'verify'
          ? (activity.status === 'ok' ? '✓' : '⚠')
          : activity.status === 'failed' ? '✗' : activity.status === 'running' ? '▸' : '✓'
        const message = activity.label + (activity.detail ? ` · ${activity.detail}` : '')
        setActivityLogs((prev) => [...prev.slice(-199), { time: nowTime(), icon, agent: 'Aiden', message, style }])
      },
      onTokens: (total) => {
        if (!restorationStillOwnsSelection()) return
        setBudget({ current: total, max: 0, remaining: 0 })
      },
      onDone: (info) => {
        if (!restorationStillOwnsSelection()) return
        aiden.clearRunHandle(restored.admission)
        settle()
        if (!fullReply && info.summary) {
          setMessages((prev) => [...prev, { id: recoveredMessageId, role: 'assistant', content: info.summary!, timestamp: Date.now(), isStreaming: false }])
        } else if (fullReply) {
          setMessages((prev) => prev.map((message) => message.id === recoveredMessageId ? { ...message, isStreaming: false } : message))
        }
      },
      onError: (message) => {
        if (!restorationStillOwnsSelection()) return
        aiden.clearRunHandle(restored.admission)
        settle()
        const failedContent = aiden.failedRunAssistantText(fullReply, message)
        setMessages((prev) => {
          const recovered = prev.some((item) => item.id === recoveredMessageId)
          const next: Message = { id: recoveredMessageId, role: 'assistant', content: failedContent, timestamp: Date.now(), isStreaming: false }
          return recovered ? prev.map((item) => item.id === recoveredMessageId ? next : item) : [...prev, next]
        })
      },
      }, { signal: controller.signal, stallMs: 2_000, maxUncertainMs: 15_000 })
    }
    void aiden.reconcileRestoredRunHandle(restored).then((resolution) => {
      if (!restorationStillOwnsSelection()) return
      if (resolution.kind === 'missing') throw new Error('stale Workbench run handle')
      restored = resolution.handle
      const durableConversation = conversationForExactRun(
        conversationsRef.current,
        restored.admission,
      )
      restoredSessionId = resolution.projection.identity.sessionId
        ?? durableConversation?.sessionId
        ?? durableConversation?.id
        ?? null
      setActiveJobId(restored.admission.jobId)
      setActiveAttemptId(restored.admission.attemptId)
      setActiveRunId(restored.admission.runId)
      activeRunIdRef.current = restored.admission.runId
      selectContext({
        sessionId: restoredSessionId,
        jobId: restored.admission.jobId,
        attemptId: restored.admission.attemptId,
        runId: restored.admission.runId,
      }, true)
      restorationSelectionGeneration = workbenchControllerRef.current.snapshot().selectionGeneration
      if (resolution.kind === 'terminal') {
        workbenchControllerRef.current.register(restored.admission, restoredSessionId)
        workbenchControllerRef.current.settle(restored.admission.jobId)
        publishController()
        aiden.clearRunHandle(restored.admission)
        settle()
        const summary = aiden.assistantOutputText(resolution.projection)
          || resolution.projection.receipt.summary
        const durableResponseExists = durableConversation?.messages.at(-1)?.role === 'assistant'
          && durableConversation.messages.at(-1)?.isStreaming !== true
          && Boolean(durableConversation.messages.at(-1)?.content.trim())
        if (durableConversation && durableResponseExists) {
          setCurrentConvId(durableConversation.id)
          setMessages([...durableConversation.messages])
        } else if (summary) {
          setMessages((prev) => prev.some((message) => message.id === recoveredMessageId)
            ? prev
            : [...prev, { id: recoveredMessageId, role: 'assistant', content: summary, timestamp: Date.now(), isStreaming: false }])
        }
        return
      }
      if (resolution.kind === 'inactive') {
        workbenchControllerRef.current.registerView({
          sessionId: restoredSessionId,
          jobId: restored.admission.jobId,
          attemptId: restored.admission.attemptId,
          runId: restored.admission.runId,
          status: normalizeActiveJobStatus(resolution.projection.receipt.status),
          statusDetail: resolution.projection.receipt.summary || 'Durable reconciliation required',
          updatedAt: Date.now(),
        })
        publishController()
        aiden.clearRunHandle(restored.admission)
        activeRunIdRef.current = null
        settle()
        return
      }
      startReplay()
    }).catch(() => {
      if (!restorationStillOwnsSelection()) return
      aiden.clearRunHandle(restored.admission)
      workbenchControllerRef.current.settle(restored.admission.jobId)
      publishController()
      activeRunIdRef.current = null
      setActiveJobId(null)
      setActiveAttemptId(null)
      setActiveRunId(null)
      settle()
      setMessages((prev) => [...prev, {
        id: recoveredMessageId,
        role: 'assistant',
        content: '⚠ saved activity could not be restored. The stale browser handle was cleared; durable state was not changed.',
        timestamp: Date.now(),
        isStreaming: false,
      }])
    })
    return () => {
      controller.abort()
      activeRunFollowControllersRef.current.delete(controller)
    }
  }, [conversationsHydrated, publishController, selectContext, recordLiveActivity])
  useEffect(() => () => {
    for (const controller of Array.from(activeRunFollowControllersRef.current)) controller.abort()
    activeRunFollowControllersRef.current.clear()
  }, [])

  // ── Plus menu state ─────────────────────────────────────────
  const [plusMenuOpen,      setPlusMenuOpen]      = useState(false)
  const [activeSubmenu,     setActiveSubmenu]     = useState<string | null>(null)
  const [channelStatuses,   setChannelStatuses]   = useState<Record<string, boolean>>({})  // eslint-disable-line @typescript-eslint/no-unused-vars
  const [channelModal,      setChannelModal]      = useState<string | null>(null)
  const [miniPrompt,        setMiniPrompt]        = useState<MiniPromptConfig | null>(null)
  const [miniPromptValue,   setMiniPromptValue]   = useState('')

  // ── Update banner ────────────────────────────────────────────
  const [updateBanner, setUpdateBanner] = useState<{ version: string; url: string } | null>(null)

  // ── Voice state ─────────────────────────────────────────────
  const [voiceStatus,    setVoiceStatus]    = useState<{ stt: boolean; tts: boolean }>({ stt: false, tts: false })
  const [isRecording,    setIsRecording]    = useState(false)
  const [ttsEnabled,     setTtsEnabled]     = useState(false)
  const [recordingTimer, setRecordingTimer] = useState(0)

  // ── Live view data ──────────────────────────────────────────
  const [systemStats,    setSystemStats]    = useState<any>(null)
  const [recentTasks,    setRecentTasks]    = useState<any[]>([])

  // ── Session ID ──────────────────────────────────────────────
  const [fallbackSessionId] = useState<string>(() => {
    if (typeof window === 'undefined') return `session_${Date.now()}`
    const stored = sessionStorage.getItem('devos_session')
    if (stored) return stored
    const newId = `session_${Date.now()}`
    sessionStorage.setItem('devos_session', newId)
    return newId
  })
  const sessionId = continuation.sessionId || fallbackSessionId
  useEffect(() => {
    if (!continuation.ready) return
    setOnboardingDone(Boolean(continuation.draft.onboardingComplete || continuation.record?.admission))
  }, [continuation.ready, continuation.record, continuation.draft.onboardingComplete])

  // ── Settings state ──────────────────────────────────────────
  const [providers,       setProviders]       = useState<any[]>([])
  const [routing,         setRouting]         = useState<any>({ mode: 'auto', fallbackToOllama: true })
  const [addingProvider,  setAddingProvider]  = useState<string | null>(null)
  const [providerKeys,    setProviderKeys]    = useState<Record<string, string>>({})
  const [providerModels,  setProviderModels]  = useState<Record<string, string>>({})
  const [savingKey,       setSavingKey]       = useState(false)

  // ── Knowledge Base state ────────────────────────────────────
  const [knowledgeFiles,    setKnowledgeFiles]    = useState<any[]>([])
  const [knowledgeStats,    setKnowledgeStats]    = useState<any>(null)
  const [uploadingFile,     setUploadingFile]     = useState(false)
  const [uploadCategory,    setUploadCategory]    = useState('general')

  // ── License / Pro state ──────────────────────────────────────
  const [pricingOpen,    setPricingOpen]    = useState(false)
  const [licenseStatus,  setLicenseStatus]  = useState<CommercialWorkbenchStatus>({
    entitlement: { state: 'community', edition: 'community' },
    product: { id: 'content-studio', activeVersion: null, previousVersion: null },
  })
  const [activatingKey,  setActivatingKey]  = useState(false)   // eslint-disable-line @typescript-eslint/no-unused-vars
  const [licenseKey,     setLicenseKey]     = useState('')
  const [licenseMsg,     setLicenseMsg]     = useState<{ type: 'success' | 'error'; text: string } | null>(null)

  // ── Sprint 19: upgrade nudge toast ───────────────────────────
  const [upgradeToast, setUpgradeToast] = useState<{ message: string; action: string; onAction: () => void } | null>(null)

  // ── Refs ────────────────────────────────────────────────────
  const inputRef         = useRef<HTMLTextAreaElement>(null)
  const kbInputRef       = useRef<HTMLInputElement>(null)
  const messagesEndRef   = useRef<HTMLDivElement>(null)
  const logsEndRef       = useRef<HTMLDivElement>(null)
  const knowledgeInputRef= useRef<HTMLInputElement>(null)
  const conversationMessagesRef = useRef(new Map<string, Message[]>());

  // ── Auto-switch modes based on execution state ──────────────
  useEffect(() => {
    if (isExecuting) {
      setUIMode('execution')
      setLiveViewOpen(true)
      setActivityOpen(true)
    } else if (uiMode === 'execution') {
      const t = setTimeout(() => {
        setUIMode('focus')
        setLiveViewOpen(false)
      }, 3000)
      return () => clearTimeout(t)
    }
  }, [isExecuting])

  // ── Load license status on mount ────────────────────────────
  useEffect(() => {
    aiden.loadCommercialStatus<CommercialWorkbenchStatus>().then(setLicenseStatus).catch(() => {})
  }, [])

  // Browser storage belongs to the origin. The current Workbench session list
  // supplies project ownership before any cached conversation is displayed.
  useEffect(() => {
    let cached: Conversation[] = []
    try {
      const saved = localStorage.getItem('devos_conversations')
      if (saved) {
        const parsed = JSON.parse(saved)
        if (Array.isArray(parsed)) cached = parsed
      }
    } catch {}
    const cachedById = new Map(cached
      .filter((conversation) => conversation && typeof conversation.id === 'string' && Array.isArray(conversation.messages))
      .map((conversation) => [conversation.id, conversation]))
    let active = true
    void aiden.listSessions().then((sessions) => {
      if (!active) return
      setConversations((prev) => {
        // Rows created during this page lifetime are already bound to this
        // Workbench instance. Reuse browser data only for server-listed IDs.
        const byId = new Map(prev.map((conversation) => [conversation.id, conversation]))
        for (const session of sessions) {
          const existing = byId.get(session.id) ?? cachedById.get(session.id)
          byId.set(session.id, {
            id: session.id,
            title: session.label || existing?.title || 'Untitled',
            timestamp: session.lastActive,
            messages: existing?.messages ?? [],
            channels: existing?.channels,
            depth: existing?.depth,
            sessionId: session.id,
            jobId: session.jobId,
            attemptId: session.attemptId,
            runId: session.runId,
            status: session.status,
          })
        }
        return Array.from(byId.values()).sort((a, b) => b.timestamp - a.timestamp)
      })
      setConversationsHydrated(true)
    })
    return () => { active = false }
  }, [])

  useEffect(() => {
    conversationsRef.current = conversations
    const messagesByConversation = new Map<string, Message[]>()
    for (const conversation of conversations) {
      messagesByConversation.set(conversation.id, conversation.messages)
      if (conversation.sessionId) messagesByConversation.set(conversation.sessionId, conversation.messages)
    }
    conversationMessagesRef.current = messagesByConversation
    if (conversationsHydrated) {
      try { localStorage.setItem('devos_conversations', JSON.stringify(conversations)) } catch {}
    }
  }, [conversations, conversationsHydrated])

  // ── Keyboard shortcuts ──────────────────────────────────────
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'k') { e.preventDefault(); startNewChat() }
      if (e.key === 'Escape') {
        if (uiMode === 'watch') setUIMode('focus')
        if (plusMenuOpen) { setPlusMenuOpen(false); setActiveSubmenu(null); setMiniPrompt(null) }
      }
      if ((e.metaKey || e.ctrlKey) && e.key === 'p') {
        e.preventDefault()
        setUIMode(m => m === 'power' ? 'focus' : 'power')
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [uiMode, settingsOpen])

  // ── Grid columns ────────────────────────────────────────────
  // ── License helpers ─────────────────────────────────────────
  const refreshLicenseStatus = useCallback(async () => {
    setLicenseStatus(await aiden.loadCommercialStatus<CommercialWorkbenchStatus>())
  }, [])

  const validateKey = useCallback(async (key: string): Promise<{ success: boolean; error?: string }> => {
    setActivatingKey(true)
    setLicenseMsg(null)
    try {
      const data = await aiden.activateCommercial<CommercialWorkbenchStatus>(key)
      setActivatingKey(false)
      setLicenseStatus(data)
      setLicenseMsg({ type: 'success', text: 'Pro activation verified for this device.' })
      setLicenseKey('')
      return { success: true }
    } catch (e: any) {
      setActivatingKey(false)
      setLicenseMsg({ type: 'error', text: `Server error: ${e.message}` })
      return { success: false, error: e.message }
    }
  }, [refreshLicenseStatus])

  const refreshCommercialStatus = useCallback(async (): Promise<{ success: boolean; error?: string }> => {
    try {
      const data = await aiden.refreshCommercial<CommercialWorkbenchStatus>()
      setLicenseStatus(data)
      return { success: true }
    } catch (error) { return { success: false, error: (error as Error).message } }
  }, [])

  const openCommercialProduct = useCallback(async (): Promise<{ success: boolean; error?: string }> => {
    try {
      const opened = await aiden.openCommercialProduct('content-studio')
      window.open(opened.url, '_blank', 'noopener,noreferrer')
      await refreshLicenseStatus()
      return { success: true }
    } catch (error) { return { success: false, error: (error as Error).message } }
  }, [refreshLicenseStatus])

  const closeCommercialProduct = useCallback(async (): Promise<{ success: boolean; error?: string }> => {
    try {
      await aiden.closeCommercialProduct('content-studio')
      await refreshLicenseStatus()
      return { success: true }
    } catch (error) { return { success: false, error: (error as Error).message } }
  }, [refreshLicenseStatus])

  // ── Conversation helpers ────────────────────────────────────
  const startNewChat = useCallback(() => {
    const id = `conv_${Date.now()}`
    workbenchControllerRef.current.newChat(id)
    publishController()
    setMainView('chat')
    setCurrentConvId(id)
    setMessages([])
    setLiveActivity([])
    setRunProjection(null)
    setRunArtifacts([])
    setAttachments([])
    setActiveJobId(null)
    setActiveAttemptId(null)
    setActiveRunId(null)
    activeRunIdRef.current = null
    setIsExecuting(false)
    setIsStreaming(false)
    setThinking(null)
    setBudget(null)
    if (typeof window !== 'undefined') window.history.pushState(window.history.state, '', window.location.pathname)
  }, [publishController])

  const clearCurrentView = useCallback(() => {
    setMessages([])
    setActivityLogs([])
    setLiveActivity([])
    setRunProjection(null)
    setRunArtifacts([])
    setThinking(null)
    setBudget(null)
  }, [])

  const refreshProjection = useCallback(() => {
    setProjectionRevision((revision) => revision + 1)
  }, [])

  const addAttachmentFiles = useCallback(async (files: readonly File[]) => {
    const pending = Array.from(files).slice(0, Math.max(0, 10 - attachments.length))
    if (pending.length === 0) return
    try {
      const uploaded = await Promise.all(pending.map((file) => aiden.uploadAttachment(file)))
      setAttachments((current) => [...current, ...uploaded].slice(0, 10))
    } catch (error) {
      setMessages((current) => [...current, {
        id: `attachment_error_${Date.now()}`,
        role: 'assistant',
        content: `Attachment could not be added: ${error instanceof Error ? error.message : String(error)}`,
        timestamp: Date.now(),
        isStreaming: false,
      }])
    }
  }, [attachments.length])

  const removeAttachment = useCallback((id: string) => {
    setAttachments((current) => current.filter((attachment) => attachment.id !== id))
  }, [])

  const loadConversation = useCallback((id: string) => {
    const conv = conversations.find(c => c.id === id)
    if (conv) {
      const selection = conv.jobId
        ? { sessionId: conv.sessionId ?? conv.id, jobId: conv.jobId, attemptId: conv.attemptId ?? null, runId: conv.runId ?? null }
        : emptySelection(conv.sessionId ?? conv.id)
      selectContext(selection)
      setCurrentConvId(id)
      setMessages(conv.messages)
      setLiveActivity(selection.jobId ? (liveActivityByJobRef.current.get(selection.jobId) ?? []) : [])
      setActiveJobId(selection.jobId)
      setActiveAttemptId(selection.attemptId)
      setActiveRunId(selection.runId)
      activeRunIdRef.current = selection.runId
      syncForegroundLifecycle(selection.jobId)
    }
  }, [conversations, selectContext, syncForegroundLifecycle])

  const selectActiveJob = useCallback((job: ReturnType<WorkbenchController['active']>[number]) => {
    selectContext({ sessionId: job.sessionId, jobId: job.jobId, attemptId: job.attemptId, runId: job.runId })
    const exactConversation = job.attemptId && job.runId !== null
      ? conversationForExactRun(conversationsRef.current, {
          jobId: job.jobId,
          attemptId: job.attemptId,
          runId: job.runId,
        })
      : null
    setCurrentConvId(exactConversation?.id || job.sessionId || job.jobId)
    setActiveJobId(job.jobId)
    setActiveAttemptId(job.attemptId)
    setActiveRunId(job.runId)
    activeRunIdRef.current = job.runId
    const stored = exactConversation?.messages
      ?? conversationMessagesRef.current.get(job.sessionId || job.jobId)
    setMessages(stored ?? [])
    setLiveActivity(liveActivityByJobRef.current.get(job.jobId) ?? [])
    syncForegroundLifecycle(job.jobId)
  }, [selectContext, syncForegroundLifecycle])

  // ── Stop execution ───────────────────────────────────────────
  const stopExecution = useCallback(async () => {
    const rid = workbenchControllerRef.current.snapshot().selected.runId ?? activeRunIdRef.current
    if (rid == null) return
    const accepted = await aiden.cancelTask(rid)
    setThinking(accepted
      ? { stage: 'cancelling', message: 'Cancellation requested…' }
      : { stage: 'working', message: 'Cancellation was not accepted; work is still running.' })
  }, [])

  // ── Send message ────────────────────────────────────────────
  const sendMessage = useCallback(async (overrideText?: string) => {
    const text = (overrideText ?? input).trim() || (attachments.length > 0 ? 'Review the attached file(s).' : '')
    if (!text || (isStreaming && selectedContext.jobId !== null)) return
    if (!executionAvailable || workbenchReadOnly) {
      setMessages((current) => [...current, {
        id: `runtime_unavailable_${Date.now()}`,
        role: 'assistant',
        content: workbenchReadOnly
          ? 'This Workbench is read-only.'
          : 'Task execution is unavailable. Open Settings → AI & Models to connect a provider.',
        timestamp: Date.now(),
        isStreaming: false,
      }])
      return
    }
    const requestSessionId = currentConvId || sessionId
    let draft: { requestKey: string; mode: 'chat' | 'work' } | undefined
    if (!overrideText) {
      try {
        const saved = await continuation.prepare(text)
        const previous = messages.filter(message => message.role === 'user').at(-1)?.content ?? ''
        const mode = saved.mode === 'auto' && saved.attachmentIds.length > 0
          ? 'work' : routeConversationRequest(saved.mode, text, previous)
        draft = { requestKey: saved.requestKey, mode }
      } catch (error) {
        setThinking({ stage: 'recovery', message: error instanceof Error ? error.message : 'Pending task could not be saved.' })
        return
      }
    }
    if (selectedContext.sessionId !== requestSessionId || selectedContext.jobId !== null) {
      selectContext(emptySelection(requestSessionId), true)
    }
    let admittedJobId: string | null = null
    let admittedAttemptId: string | null = null
    let admittedRunId: number | null = null
    const isForeground = () => {
      const selected = workbenchControllerRef.current.snapshot().selected
      return selected.sessionId === requestSessionId
        && (admittedJobId === null || selected.jobId === admittedJobId)
    }

    const attachmentSnapshot = [...attachments]
    const userMsg: Message = {
      id: `msg_${Date.now()}`, role: 'user',
      content: text, timestamp: Date.now(), attachments: attachmentSnapshot,
    }
    const newMessages = [...messages, userMsg]
    conversationMessagesRef.current.set(requestSessionId, newMessages)
    setMessages(newMessages)
    // The normal admission transaction clears a submitted draft.
    setLiveActivity([])
    if (!overrideText && inputRef.current) inputRef.current.style.height = 'auto'
    setIsStreaming(true)
    setIsExecuting(true)
    setThinking({ stage: 'understanding', message: 'Understanding…' })

    const thinkingId = `thinking_${Date.now()}`
    setMessages(m => [...m, { id: thinkingId, role: 'assistant', content: '', timestamp: Date.now(), isStreaming: true }])

    let fullReply = ''
    let turnMessages = [...newMessages, { id: thinkingId, role: 'assistant' as const, content: '', timestamp: Date.now(), isStreaming: true }]
    conversationMessagesRef.current.set(requestSessionId, turnMessages)
    activeRunIdRef.current = null
    setActiveRunId(null)
    const followController = new AbortController()
    activeRunFollowAbortRef.current = followController
    activeRunFollowControllersRef.current.add(followController)

    const nowTime = () => new Date().toLocaleTimeString('en', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' })
    const pushActivity = (icon: string, message: string, style: ActivityLog['style']) => {
      if (!isForeground()) return
      setActivityLogs(prev => [...prev.slice(-199), { time: nowTime(), icon, agent: 'Aiden', message, style }])
    }
    const persistTurn = () => {
      conversationMessagesRef.current.set(requestSessionId, turnMessages)
      setConversations(prev => {
        const existing = prev.find(c => c.id === requestSessionId)
        if (existing) return prev.map(c => c.id === requestSessionId ? {
          ...c, messages: turnMessages, timestamp: Date.now(),
          jobId: admittedJobId ?? c.jobId,
          attemptId: admittedAttemptId ?? c.attemptId,
          runId: admittedRunId ?? c.runId,
          sessionId: requestSessionId,
        } : c)
        return [{
          id: requestSessionId, title: userMsg.content.slice(0, 40), timestamp: Date.now(),
          messages: turnMessages, sessionId: requestSessionId,
          jobId: admittedJobId ?? undefined,
          attemptId: admittedAttemptId ?? undefined,
          runId: admittedRunId ?? undefined,
        }, ...prev]
      })
      if (isForeground()) setMessages(turnMessages)
    }

    // Send onto the v4 safe job path; stream the reply + activity back. Tool calls
    // and verified/unverified verdicts go to the Activity view, NOT the chat.
    await aiden.runTask(userMsg.content, {
      onAdmission: (admission) => {
        if (draft) void continuation.reconcile().catch(() => {})
        const attachToForeground = shouldAttachAdmission(
          workbenchControllerRef.current.snapshot().selected,
          requestSessionId,
        )
        admittedJobId = admission.jobId
        admittedAttemptId = admission.attemptId
        admittedRunId = admission.runId
        workbenchControllerRef.current.register(admission, requestSessionId, userMsg.content)
        publishController()
        if (attachToForeground) {
          activeRunIdRef.current = admission.runId
          setActiveJobId(admission.jobId)
          setActiveAttemptId(admission.attemptId)
          setActiveRunId(admission.runId)
          selectContext({ sessionId: requestSessionId, jobId: admission.jobId, attemptId: admission.attemptId, runId: admission.runId }, true)
        }
      },
      onRunId:    (rid) => { if (isForeground()) { activeRunIdRef.current = rid; setActiveRunId(rid) } },
      onThinking: (stage, message) => { if (isForeground()) setThinking({ stage, message }) },
      onReply:    (chunk) => {
        if (isForeground()) setThinking(null)
        fullReply += chunk
        turnMessages = turnMessages.map(msg => msg.id === thinkingId ? { ...msg, content: fullReply, isStreaming: true } : msg)
        conversationMessagesRef.current.set(requestSessionId, turnMessages)
        if (isForeground()) setMessages(turnMessages)
      },
      onReplySnapshot: (content) => {
        if (isForeground()) setThinking(null)
        fullReply = content
        turnMessages = turnMessages.map(msg => msg.id === thinkingId ? { ...msg, content, isStreaming: true } : msg)
        conversationMessagesRef.current.set(requestSessionId, turnMessages)
        if (isForeground()) setMessages(turnMessages)
      },
      onActivity: (a) => {
        if (admittedJobId) recordLiveActivity(admittedJobId, a, isForeground())
        const style: ActivityLog['style'] =
          a.status === 'ok' ? 'ok' : (a.status === 'failed' || a.status === 'warn') ? 'err' : 'active'
        const icon = a.kind === 'verify'
          ? (a.status === 'ok' ? '✓' : '⚠')
          : a.status === 'failed' ? '✗' : a.status === 'running' ? '▸' : '✓'
        pushActivity(icon, a.label + (a.detail ? ` · ${a.detail}` : ''), style)
      },
      onTokens: (total) => { if (isForeground()) setBudget({ current: total, max: 0, remaining: 0 }) },
      onDone: (info) => {
        if (admittedJobId && admittedAttemptId && admittedRunId !== null) {
          aiden.clearRunHandle({ jobId: admittedJobId, attemptId: admittedAttemptId, runId: admittedRunId })
        }
        if (admittedJobId) {
          workbenchControllerRef.current.settle(admittedJobId)
          publishController()
        }
        if (activeRunFollowAbortRef.current === followController) activeRunFollowAbortRef.current = null
        activeRunFollowControllersRef.current.delete(followController)
        if (isForeground()) { setThinking(null); setBudget(null); setIsExecuting(false); setIsStreaming(false) }
        const finalContent = fullReply
          || (info.stopped
            ? '_Stopped._'
            : '_Task completed — no written reply was emitted. Open the **Activity** tab to see what ran._')
        const finalMsg: Message = { id: thinkingId, role: 'assistant', content: finalContent, timestamp: Date.now(), isStreaming: false }
        turnMessages = turnMessages.map(m => m.id === thinkingId ? finalMsg : m)
        persistTurn()
        if (isForeground()) refreshProjection()
      },
      onError: (message) => {
        if (draft) void continuation.reconcile().catch(() => {})
        if (admittedJobId && admittedAttemptId && admittedRunId !== null) {
          aiden.clearRunHandle({ jobId: admittedJobId, attemptId: admittedAttemptId, runId: admittedRunId })
        }
        if (admittedJobId) {
          workbenchControllerRef.current.settle(admittedJobId)
          publishController()
        }
        if (activeRunFollowAbortRef.current === followController) activeRunFollowAbortRef.current = null
        activeRunFollowControllersRef.current.delete(followController)
        if (isForeground()) { setThinking(null); setBudget(null); setIsExecuting(false); setIsStreaming(false) }
        turnMessages = turnMessages.map(msg => msg.id === thinkingId
          ? { ...msg, content: aiden.failedRunAssistantText(fullReply, message), isStreaming: false }
          : msg)
        persistTurn()
        if (isForeground()) refreshProjection()
      },
    }, { signal: followController.signal }, {
      sessionId: requestSessionId,
      draft,
      attachmentIds: attachmentSnapshot.map((attachment) => attachment.id),
    })
  }, [input, attachments, isStreaming, messages, selectedContext, currentConvId, sessionId, selectContext, publishController, executionAvailable, workbenchReadOnly, refreshProjection, recordLiveActivity, continuation])

  // ── Quick upload (chat + button) ────────────────────────────
  const handleQuickUpload = useCallback(async (e: ChangeEvent<HTMLInputElement>) => {
    await addAttachmentFiles(Array.from(e.target.files ?? []))
    if (kbInputRef.current) kbInputRef.current.value = ''
  }, [addAttachmentFiles])

  // ── Settings: API Key handlers ──────────────────────────────
  const saveKey = useCallback(async (providerID: string) => {
    const key   = (providerKeys[providerID] || '').trim()
    const model = providerModels[providerID] || ''
    if (!key) return
    setSavingKey(true)
    try {
      await fetch('/api/providers/add', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: providerID, key, model: model || undefined }),
      })
      setProviderKeys(prev => { const n = { ...prev }; delete n[providerID]; return n })
      setProviderModels(prev => { const n = { ...prev }; delete n[providerID]; return n })
      setAddingProvider(null)
      const d = await fetch('/api/providers').then(r => r.json()) as any
      setProviders(d.apis || [])
    } catch {}
    setSavingKey(false)
  }, [providerKeys, providerModels])

  const toggleProvider = useCallback(async (name: string, enabled: boolean) => {
    await fetch(`/api/providers/${encodeURIComponent(name)}`, {
      method:  'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled }),
    }).catch(() => {})
    setProviders(prev => prev.map((p: any) => p.name === name ? { ...p, enabled } : p))
  }, [])

  const deleteProvider = useCallback(async (name: string) => {
    if (!window.confirm(`Remove ${name}?`)) return
    await fetch(`/api/providers/${encodeURIComponent(name)}`, { method: 'DELETE' }).catch(() => {})
    setProviders(prev => prev.filter((p: any) => p.name !== name))
  }, [])

  const resetLimits = useCallback(async () => {
    await fetch('/api/providers/reset-limits', { method: 'POST' }).catch(() => {})
    setProviders(prev => prev.map((p: any) => ({ ...p, rateLimited: false })))
  }, [])

  // ── Settings: Knowledge Base handlers ───────────────────────
  const handleKnowledgeUpload = useCallback(async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file) return
    setUploadingFile(true)
    try {
      const fd = new FormData()
      fd.append('file', file)
      fd.append('category', uploadCategory)

      // Start async upload — get jobId immediately
      const r = await fetch('/api/knowledge/upload/async', { method: 'POST', body: fd })
      const d = await r.json() as any
      // Sprint 19: handle free tier limit / upgrade nudge
      if (r.status === 403 && d.upgrade) {
        setUpgradeToast({ message: d.message, action: 'Upgrade to Pro', onAction: () => setPricingOpen(true) })
        setUploadingFile(false)
        return
      }
      if (!d.success) { setUploadingFile(false); return }

      const jobId = d.jobId as string

      // Poll until done or error
      await new Promise<void>((resolve) => {
        const iv = setInterval(async () => {
          try {
            const pr = await fetch(`/api/knowledge/progress/${encodeURIComponent(jobId)}`).then(x => x.json()) as any
            if (pr.status === 'done' || pr.status === 'error') { clearInterval(iv); resolve() }
          } catch { clearInterval(iv); resolve() }
        }, 600)
      })

      // Refresh list + stats after completion
      const updated = await fetch('/api/knowledge').then(r2 => r2.json()) as any
      setKnowledgeFiles(Array.isArray(updated.files) ? updated.files : [])
      const stats = await fetch('/api/knowledge/stats').then(r2 => r2.json()) as any
      setKnowledgeStats(stats)

    } catch {}
    setUploadingFile(false)
    if (knowledgeInputRef.current) knowledgeInputRef.current.value = ''
  }, [uploadCategory])

  const handleKnowledgeDelete = useCallback(async (fileId: string) => {
    if (!window.confirm('Remove this file from knowledge base?')) return
    await fetch(`/api/knowledge/${encodeURIComponent(fileId)}`, { method: 'DELETE' }).catch(() => {})
    setKnowledgeFiles(prev => prev.filter((f: any) => f.id !== fileId))
  }, [])

  // ── Plus menu handlers ───────────────────────────────────────
  const takeScreenshot = useCallback(() => {
    setPlusMenuOpen(false)
    setActiveSubmenu(null)
    sendMessage('Take a screenshot of the current screen, save it as a durable run Artifact, verify the exact bytes, and report the Artifact and Evidence locations.')
  }, [sendMessage, setPlusMenuOpen, setActiveSubmenu])

  const submitMiniPrompt = useCallback(() => {
    if (!miniPromptValue.trim() || !miniPrompt) return

    const val = miniPromptValue.trim()
    setPlusMenuOpen(false)
    setActiveSubmenu(null)
    setMiniPrompt(null)
    setMiniPromptValue('')

    if (miniPrompt.type === 'stocks') {
      // Stocks: use direct phrasing and send
      sendMessage(`get stock data for ${val}`)
    } else {
      const prefixes: Record<string, string> = {
        websearch: 'Search the web for:',
        research:  'Do deep research on:',
      }
      sendMessage(`${prefixes[miniPrompt.type] ?? ''} ${val}`.trim())
    }
  }, [miniPromptValue, miniPrompt, sendMessage])

  // ── Voice recording handler ──────────────────────────────────
  const startRecording = useCallback(async () => {
    if (isRecording || isStreaming) return
    const now = new Date().toLocaleTimeString('en', { hour12: false })
    setActivityLogs((previous) => [...previous.slice(-99), {
      time: now, icon: '!', agent: 'Aiden',
      message: 'Voice is unavailable in this Workbench runtime.', style: 'default',
    }])
  }, [isRecording, isStreaming])

  // ── Context value ───────────────────────────────────────────
  const ctxValue: DevOSCtxType = {
    uiMode, setUIMode, execMode, setExecMode,
    draftReady: continuation.ready && !continuation.pending && (!currentConvId || continuation.sessionId === currentConvId),
    historyOpen, setHistoryOpen, liveViewOpen, setLiveViewOpen, collapseLiveExecution, reopenLiveExecution,
    activityOpen, setActivityOpen, settingsOpen, setSettingsOpen,
    settingsTab, setSettingsTab, mainView, setMainView, openWorkbenchDestination,
    resumeOnboarding: () => { setSettingsOpen(false); setOnboardingDone(false); setOnboardingVisible(true) },
    appearance, setAppearance, density, setDensity,
    isExecuting, isStreaming, thinking, budget, activeModel, activeProvider, runtimeConnection, runtimeVersion, runtimeEdition,
    executionAvailable, executionQueue, workbenchReadOnly,
    runProjection, runArtifacts, capabilities, browserSession, controlBrowser,
    liveExecution, liveExecutionSelection, selectLiveExecutionSurface, toggleLiveExecutionPin,
    selectedContext, activeJobs: workbenchControllerRef.current.active(),
    presence, presenceBriefing, refreshPresence,
    messages, setMessages, conversations, setConversations, currentConvId,
    input, setInput,
    activityLogs, setActivityLogs, liveActivity, screenshot, setScreenshot, sessionId,
    systemStats, recentTasks,
    sendMessage, stopExecution, startNewChat, loadConversation,
    selectActiveJob,
    handleQuickUpload,
    addAttachmentFiles, attachments, removeAttachment, refreshProjection, clearCurrentView,
    inputRef, kbInputRef, messagesEndRef, logsEndRef,
    // Plus menu
    plusMenuOpen, setPlusMenuOpen,
    activeSubmenu, setActiveSubmenu,
    channelStatuses,
    channelModal, setChannelModal,
    miniPrompt, setMiniPrompt,
    miniPromptValue, setMiniPromptValue,
    takeScreenshot, submitMiniPrompt,
    // Voice
    voiceStatus, isRecording, ttsEnabled, setTtsEnabled, recordingTimer, startRecording,
    // API keys
    providers, routing, addingProvider, setAddingProvider,
    providerKeys, setProviderKeys, providerModels, setProviderModels,
    savingKey, saveKey, toggleProvider, deleteProvider, resetLimits,
    // Knowledge base
    knowledgeFiles, knowledgeStats, uploadingFile,
    uploadCategory, setUploadCategory, knowledgeInputRef,
    handleKnowledgeUpload, handleKnowledgeDelete,
    // License / Pro
    pricingOpen, setPricingOpen,
    licenseStatus, licenseKey, setLicenseKey,
    activatingKey, licenseMsg, setLicenseMsg,
    validateKey, refreshCommercialStatus,
    // Update banner
    updateBanner, setUpdateBanner,
    controllerRevision,
  }

  // ── Loading splash ──────────────────────────────────────────
  if (onboardingDone === null) return (
    <div style={{
      height: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center',
      background: 'var(--bg)', color: 'var(--muted)', fontFamily: 'var(--mono)', fontSize: 12,
    }}>
      {continuation.error ? (
        <section role="alert">
          <p>{continuation.error}</p>
          <button type="button" onClick={() => window.location.reload()}>Reload Workbench</button>
        </section>
      ) : <span role="status">Loading Workbench…</span>}
    </div>
  )

  // ── Dashboard ───────────────────────────────────────────────
  return (
    <DevOSCtx.Provider value={ctxValue}>
      <div className="workbench-shell" style={{
        display: 'flex', flexDirection: 'column',
        height: '100vh', background: 'var(--bg)',
        color: 'var(--text)', fontFamily: 'var(--sans)', overflow: 'hidden',
      }}>
        <NavBar />
        {updateBanner && (
          <div style={{
            display: 'flex', alignItems: 'center', gap: 8,
            padding: '6px 16px', background: 'rgba(251,146,60,0.12)',
            borderBottom: '1px solid rgba(251,146,60,0.3)',
            fontFamily: 'var(--mono)', fontSize: 11, color: 'var(--orange)',
          }}>
            <span>🚀</span>
            <span style={{ flex: 1 }}>
              Update available: <strong>v{updateBanner.version}</strong> —{' '}
              <span
                onClick={() => { setSettingsOpen(true); setSettingsTab('updates') }}
                style={{ cursor: 'pointer', textDecoration: 'underline' }}>
                View in Settings
              </span>
            </span>
            <button onClick={() => setUpdateBanner(null)} style={{
              background: 'none', border: 'none', color: 'var(--muted)', cursor: 'pointer',
              fontSize: 14, padding: '0 4px', lineHeight: 1,
            }}>✕</button>
          </div>
        )}
        <div className={`workbench-grid ${historyOpen ? 'sidebar-open' : 'sidebar-closed'} ${liveViewOpen && liveExecution?.surfaces.length ? 'live-execution-open' : ''}`} style={{
          flex: 1, display: 'grid', overflow: 'hidden',
          transition: 'grid-template-columns 0.3s cubic-bezier(0.22,1,0.36,1)',
        }}>
          <HistorySidebar />
          <div className="workbench-main" style={{ display: 'flex', flexDirection: 'column', minWidth: 0, overflow: 'hidden' }}>
            <div style={{ flex: 1, minHeight: 0, display: mainView === 'chat' ? 'flex' : 'none', flexDirection: 'column' }}>
              <ChatPanel visible={mainView === 'chat'} />
            </div>
            {mainView === 'activity' && (
              <ActivityView
                logs={activityLogs}
                jobId={activeJobId}
                attemptId={activeAttemptId}
                runId={activeRunId}
                onContinued={(jobId, attemptId, runId) => {
                  setActiveJobId(jobId)
                  setActiveAttemptId(attemptId)
                  setActiveRunId(runId)
                  activeRunIdRef.current = runId
                }}
                onRetried={(jobId, attemptId, runId, retrySessionId) => {
                  setActiveJobId(jobId)
                  setActiveAttemptId(attemptId)
                  setActiveRunId(runId)
                  activeRunIdRef.current = runId
                  selectContext({ sessionId: retrySessionId, jobId, attemptId, runId })
                }}
              />
            )}
            {mainView === 'artifacts' && <ArtifactsView />}
            {(mainView === 'apps' || mainView === 'connections') && <AppsView />}
            {mainView === 'content-studio' && <ContentStudioComingSoon />}
            {mainView === 'skills' && <section className="workspace-surface" aria-label="Skills and tools"><h1>Skills &amp; Tools</h1><SkillsManager /><ProductButton onClick={() => openWorkbenchDestination({ settings: 'capabilities' })}>Manage capability extensions</ProductButton></section>}
            {mainView === 'brain' && <section className="workspace-surface" aria-label="Brain"><LearningSettingsTab standalone /></section>}
            {mainView === 'automations' && <AutomationsView />}
            {mainView === 'sponsors' && <SponsorsView />}
            {!liveViewOpen && liveExecution?.surfaces.length ? (
              <button type="button" className="live-execution-reopen" onClick={reopenLiveExecution}>Open Live Execution</button>
            ) : null}
          </div>
          {mainView === 'chat' && <LiveExecutionPane />}
        </div>
        <StatusBar />
        {settingsOpen && <SettingsDrawer />}
        {channelModal && <ChannelModal />}
        {pricingOpen && (
          <PricingModal
            onClose={() => { setPricingOpen(false); setLicenseMsg(null) }}
            onActivate={validateKey}
            onRefresh={refreshCommercialStatus}
            onOpenProduct={openCommercialProduct}
            onCloseProduct={closeCommercialProduct}
            currentStatus={licenseStatus}
          />
        )}
        {upgradeToast && (
          <UpgradeToast
            message={upgradeToast.message}
            action={upgradeToast.action}
            onAction={upgradeToast.onAction}
            onDismiss={() => setUpgradeToast(null)}
          />
        )}
        {onboardingDone === false && onboardingVisible && (
          <OnboardingModal
            key={currentConvId || sessionId}
            sessionId={currentConvId || sessionId}
            draft={input}
            onDraftChange={setInput}
            attachmentNames={attachments.map(attachment => attachment.name)}
            mode={execMode}
            progress={continuation.draft}
            onProgress={continuation.update}
            persistenceStatus={continuation.error || (!continuation.ready ? 'Loading saved progress…' : continuation.saving ? 'Saving progress…' : 'Progress saved on this computer.')}
            canEdit={continuation.ready && !continuation.pending && !continuation.error}
            onOpenSettings={(tab, connectionKind) => { openWorkbenchDestination({ settings: tab, connectionKind }) }}
            onOpenApps={() => { openWorkbenchDestination({ view: 'apps' }) }}
            onDismiss={() => { setOnboardingVisible(false) }}
            onComplete={(choice) => {
              try {
                window.localStorage.setItem('aiden:first-run:v1', 'complete')
                window.localStorage.removeItem('aiden:first-run:step:v1')
              } catch { /* Completion does not require browser storage. */ }
              setMainView('chat')
              setInput(choice)
              continuation.update({ onboardingComplete: true })
              setOnboardingDone(true)
            }}
          />
        )}
      </div>
    </DevOSCtx.Provider>
  )
}
