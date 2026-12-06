'use client'

import { useEffect, useRef, useState } from 'react'
import type { ModelConnectionKind } from '../../core/v4/product/modelConnection'
import type { WorkbenchSettingsSection } from '../lib/workbenchNavigation'
import { useReadinessSnapshot } from '../lib/useReadinessSnapshot'
import { presentReadinessItem } from '../lib/readinessPresentation'
import { ProductButton, StatusBadge } from './ProductUI'
import { ModelConnectionChoices } from './ModelConnectionChoices'
import type { PendingTaskDraft } from '../lib/taskContinuation'
import { DevelopmentPrerequisites } from './DevelopmentPrerequisites'
import { AidenMark } from './AidenMark'

export type GuidedStartProps = {
  sessionId: string
  draft: string
  onDraftChange: (value: string) => void
  attachmentNames: string[]
  mode: string
  onComplete: (choice: string) => void
  onOpenSettings: (tab: WorkbenchSettingsSection, connectionKind?: ModelConnectionKind) => void
  onFullSetup: () => void
  onDismiss: () => void
  progress?: PendingTaskDraft
  onProgress?: (patch: Partial<PendingTaskDraft>) => void
  persistenceStatus?: string
  canEdit?: boolean
}

const steps = ['Start your way', 'First useful task', 'Review access and cost', 'Run and reopen']

/** Guided presentation of existing setup and the ordinary composer. No grants or execution. */
export function GuidedStart(props: GuidedStartProps) {
  const storageKey = `aiden:guided-start:step:v1:${encodeURIComponent(props.sessionId)}`
  const [localStep, setLocalStep] = useState(0)
  const step = props.progress?.step ?? localStep
  const setStep = (next: number | ((value: number) => number)) => {
    const value = typeof next === 'function' ? next(step) : next
    if (props.onProgress) props.onProgress({ step: value })
    else setLocalStep(value)
  }
  const [restoredScope, setRestoredScope] = useState<string | null>(null)
  const title = useRef<HTMLHeadingElement>(null)
  const dialog = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const { snapshot, error, checking, refresh } = useReadinessSnapshot(props.sessionId)
  const provider = snapshot?.items.find(item => item.id === 'chat-provider')
  const providerStatus = provider ? presentReadinessItem(provider) : null

  useEffect(() => {
    let saved = 0
    try {
      const raw = window.localStorage.getItem(storageKey)
      if (raw && /^[0-3]$/.test(raw)) saved = Number(raw)
    } catch { /* Navigation remains usable without browser storage. */ }
    setLocalStep(saved)
    setRestoredScope(storageKey)
  }, [storageKey])
  useEffect(() => {
    if (props.progress || restoredScope !== storageKey) return
    try { window.localStorage.setItem(storageKey, String(step)) } catch { /* No credential or task text is stored here. */ }
  }, [storageKey, step, restoredScope, props.progress])
  useEffect(() => {
    if (content.current) content.current.scrollTop = 0
    title.current?.focus()
  }, [step])

  return <>
    <div className="guided-start-backdrop" />
    <div ref={dialog} className="onboarding-dialog guided-start" role="dialog" aria-modal="true"
      aria-labelledby="guided-start-title" aria-describedby="guided-start-detail" onKeyDown={event => {
        if (event.key === 'Escape') { event.preventDefault(); props.onDismiss(); return }
        if (event.key !== 'Tab') return
        const controls = Array.from(dialog.current?.querySelectorAll<HTMLElement>('button:not([disabled]), textarea, a[href]') ?? [])
        const first = controls[0], last = controls.at(-1)
        if (event.shiftKey && (document.activeElement === first || document.activeElement === title.current)) { event.preventDefault(); last?.focus() }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus() }
      }}>
      <p className="guided-start-step">Guided start · {step + 1} of {steps.length}</p>
      {step === 0 && <AidenMark size={42} />}
      <h2 ref={title} tabIndex={-1} id="guided-start-title">{steps[step]}</h2>
      <div ref={content} className="guided-start-content">
      {step === 0 && <>
        <p id="guided-start-detail">Choose how to connect a model. Existing connections and preferences stay in place.</p>
        <ModelConnectionChoices onSelect={kind => props.onOpenSettings('model', kind)} />
        <p>Free BYOK needs no Aiden Cloud account. Your provider bills its inference usage. An on-device model is a processing choice; it does not turn off every network feature.</p>
        <div className="guided-start-managed"><strong>Pro · Aiden Cloud</strong><p>Managed inference requires sign-in, a server-confirmed plan and an available service. Prices and availability come from Plans &amp; billing.</p><ProductButton onClick={() => props.onOpenSettings('pro')}>Check managed availability</ProductButton></div>
      </>}
      {step === 1 && <>
        <p id="guided-start-detail">Ask for any supported task. Choose files, accounts and permissions only when that task needs them.</p>
        <label htmlFor="guided-start-request">Your first request</label>
        <textarea id="guided-start-request" rows={5} disabled={props.canEdit === false} value={props.draft} onChange={event => props.onDraftChange(event.target.value)} placeholder="What would you like help with?" />
        <div className="onboarding-actions"><ProductButton onClick={() => props.onDraftChange('Help me understand a topic: ')}>Understand a topic</ProductButton><ProductButton onClick={() => props.onDraftChange('Summarize the file I will select: ')}>Summarize a file</ProductButton></div>
        <p>These examples prepare a request. You can select files in the normal composer. App connections, voice and background sync are optional.</p>
        <details><summary>Check this computer for development tasks</summary><DevelopmentPrerequisites /></details>
      </>}
      {step === 2 && <>
        <p id="guided-start-detail">Review the current setup. These choices do not approve actions or start work.</p>
        <dl className="guided-start-review"><dt>Request</dt><dd>{props.draft || 'No request yet — return to the previous step.'}</dd><dt>Selected files</dt><dd>{props.attachmentNames.length ? props.attachmentNames.join(', ') : 'None selected'}</dd><dt>Current mode</dt><dd>{props.mode}</dd><dt>Observed model setup</dt><dd>{checking ? 'Checking…' : provider?.detail ?? 'Not checked'}</dd></dl>
        {providerStatus && <StatusBadge tone={providerStatus.tone}>{providerStatus.label}</StatusBadge>}
        <p>Provider usage, permitted actions and any job budget still apply when you submit. A saved key does not prove quota. Review the selected provider and account before sharing task content.</p>
        <p>Memory and background sync keep their existing settings. This setup does not turn either on. Local execution with cloud inference is not fully offline.</p>
        <div className="onboarding-actions"><ProductButton onClick={() => props.onOpenSettings('model')}>Review model and account</ProductButton><ProductButton onClick={() => props.onOpenSettings('privacy')}>Review privacy</ProductButton><ProductButton onClick={() => props.onOpenSettings('runtime')}>Review execution readiness</ProductButton></div>
      </>}
      {step === 3 && <>
        <p id="guided-start-detail">Continue in the normal composer, review your request and send it when ready. Setup has not run the task.</p>
        <p>Reopen the answer, task or artifact from its conversation history. A blocked or failed task will still need attention; finishing setup is not a successful result.</p>
        <ProductButton variant="primary" disabled={props.canEdit === false || !props.draft.trim()} onClick={() => props.onComplete(props.draft)}>Continue with this request</ProductButton>
      </>}
      {error && <p role="alert">{error}</p>}
      {props.persistenceStatus && <p role="status">{props.persistenceStatus}</p>}
      </div>
      <div className="onboarding-actions">
        {step > 0 && <ProductButton onClick={() => setStep(value => value - 1)}>Back</ProductButton>}
        {step < steps.length - 1 && <ProductButton variant="primary" disabled={props.canEdit === false || (step === 1 && !props.draft.trim())} onClick={() => setStep(value => value + 1)}>Continue</ProductButton>}
        <ProductButton disabled={checking} onClick={() => { void refresh() }}>{checking ? 'Checking…' : 'Recheck readiness'}</ProductButton>
      </div>
      <div className="onboarding-actions"><ProductButton variant="ghost" onClick={props.onFullSetup}>Full Setup</ProductButton><ProductButton variant="ghost" onClick={props.onDismiss}>Continue to Workbench</ProductButton></div>
    </div>
  </>
}
