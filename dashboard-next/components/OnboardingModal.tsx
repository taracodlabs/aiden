'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { projectStarterActions } from '../lib/workbenchProduct'
import { onboardingReadiness, readOnboardingStep, saveOnboardingStep } from '../lib/onboardingProgress'
import { ProductButton, StatusBadge } from './ProductUI'
import { ProductIcon, type ProductIconName } from './ProductIcon'
import { ModelConnectionChoices } from './ModelConnectionChoices'
import type { ModelConnectionKind } from '../../core/v4/product/modelConnection'
import type { WorkbenchSettingsSection } from '../lib/workbenchNavigation'
import { presentReadinessItem } from '../lib/readinessPresentation'
import { useReadinessSnapshot } from '../lib/useReadinessSnapshot'
import { GuidedStart, type GuidedStartProps } from './GuidedStart'
import { DevelopmentPrerequisites } from './DevelopmentPrerequisites'

type StepId = 'welcome' | 'computer' | 'ai' | 'browser' | 'coding' | 'apps' | 'ready'

const STEP_ORDER: Array<{ id: StepId; title: string; readinessId?: string; optional?: boolean }> = [
  { id: 'welcome', title: 'Welcome' },
  { id: 'computer', title: 'Check this computer', readinessId: 'workspace' },
  { id: 'ai', title: 'Connect AI', readinessId: 'chat-provider' },
  { id: 'browser', title: 'Browser access', readinessId: 'browser', optional: true },
  { id: 'coding', title: 'Coding setup', readinessId: 'coding-provider', optional: true },
  { id: 'apps', title: 'Apps', readinessId: 'apps', optional: true },
  { id: 'ready', title: 'Ready' },
]

export function OnboardingModal(props: Omit<GuidedStartProps, 'onFullSetup'> & { onOpenApps: () => void }) {
  const [localFullSetup, setLocalFullSetup] = useState(false)
  const fullSetup = props.progress ? props.progress.flow === 'full' : localFullSetup
  const setFullSetup = (value: boolean) => props.onProgress ? props.onProgress({ flow: value ? 'full' : 'guided' }) : setLocalFullSetup(value)
  return fullSetup
    ? <FullSetup {...props} onGuidedStart={() => setFullSetup(false)} />
    : <GuidedStart {...props} onFullSetup={() => setFullSetup(true)} />
}

function FullSetup({
  sessionId,
  onComplete,
  onOpenSettings,
  onOpenApps,
  onDismiss,
  onGuidedStart,
  progress,
  onProgress,
  persistenceStatus,
}: {
  sessionId: string
  onComplete: (choice: string) => void
  onOpenSettings: (tab: WorkbenchSettingsSection, connectionKind?: ModelConnectionKind) => void
  onOpenApps: () => void
  onDismiss: () => void
  onGuidedStart: () => void
  progress?: GuidedStartProps['progress']
  onProgress?: GuidedStartProps['onProgress']
  persistenceStatus?: string
}) {
  const dialogRef = useRef<HTMLDivElement>(null)
  const [localIndex, setLocalIndex] = useState(0)
  const index = progress?.fullSetupStep ?? localIndex
  const setIndex = (next: number | ((value: number) => number)) => {
    const value = typeof next === 'function' ? next(index) : next
    if (onProgress) onProgress({ fullSetupStep: value })
    else setLocalIndex(value)
  }
  const [restored, setRestored] = useState(false)
  const { snapshot: readiness, error, checking, refresh } = useReadinessSnapshot(sessionId)
  useEffect(() => {
    try { setLocalIndex(readOnboardingStep(window.localStorage, STEP_ORDER.length)) } catch { /* Local storage may be disabled. */ }
    setRestored(true)
  }, [])
  useEffect(() => {
    if (restored && !progress) { try { saveOnboardingStep(window.localStorage, index) } catch { /* Local storage may be disabled. */ } }
  }, [index, restored, progress])

  const current = STEP_ORDER[index]
  const readinessItem = useMemo(
    () => current.readinessId ? readiness?.items.find((item) => item.id === current.readinessId) : undefined,
    [current.readinessId, readiness],
  )
  const complete = readinessItem?.ready === true
  const starterActions = useMemo(() => projectStarterActions(readiness?.items ?? []), [readiness])
  const chatReady = readiness?.items.find((item) => item.id === 'chat-provider')?.ready === true
  const canStart = onboardingReadiness(readiness).canStart
  const readinessLabel = readinessItem ? presentReadinessItem(readinessItem) : null
  const next = () => setIndex((value) => Math.min(STEP_ORDER.length - 1, value + 1))
  const back = () => setIndex((value) => Math.max(0, value - 1))

  useEffect(() => {
    const dialog = dialogRef.current
    const firstControl = dialog?.querySelector<HTMLElement>('button:not([disabled]), a[href], input:not([disabled])')
    firstControl?.focus()
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && index > 0) {
        event.preventDefault()
        back()
        return
      }
      if (event.key === 'Tab' && dialog) {
        const controls = Array.from(dialog.querySelectorAll<HTMLElement>('button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled])'))
        if (controls.length === 0) return
        const first = controls[0]
        const last = controls[controls.length - 1]
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault()
          last.focus()
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault()
          first.focus()
        }
      }
    }
    dialog?.addEventListener('keydown', onKeyDown)
    return () => dialog?.removeEventListener('keydown', onKeyDown)
  }, [index])

  const action = () => {
    if (!readinessItem) return null
    if (readinessItem.availableActions.includes('manage_provider')) {
      return <ProductButton variant="primary" onClick={() => onOpenSettings('model')}>Open AI &amp; Models</ProductButton>
    }
    if (readinessItem.availableActions.includes('manage_apps')) {
      return <ProductButton variant="primary" onClick={onOpenApps}>Open Apps</ProductButton>
    }
    if (readinessItem.availableActions.includes('manage_coding')) {
      return <ProductButton variant="primary" onClick={() => onOpenSettings('coding')}>Open Coding setup</ProductButton>
    }
    return <ProductButton variant="primary" onClick={() => onOpenSettings('runtime')}>Open Readiness</ProductButton>
  }

  return (
    <>
      <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.85)', backdropFilter: 'blur(6px)', zIndex: 1000 }} />
      <div ref={dialogRef} className="onboarding-dialog" role="dialog" aria-modal="true" aria-labelledby="onboarding-title" aria-describedby="onboarding-detail" style={{
        position: 'fixed', top: '50%', left: '50%', transform: 'translate(-50%,-50%)',
        zIndex: 1001,
      }}>
        <div style={{ display: 'flex', gap: 5, marginBottom: 28 }}>
          {STEP_ORDER.map((step, stepIndex) => <div key={step.id} style={{ height: 3, flex: 1, borderRadius: 2, background: stepIndex <= index ? '#f97316' : '#2a2a2a' }} />)}
        </div>

        {current.id === 'welcome' ? (
          <div>
            <span className="onboarding-icon" aria-hidden="true">A</span>
            <h2 id="onboarding-title">Welcome to Aiden</h2>
            <p id="onboarding-detail">
              Connect a model, then ask your first task. No Aiden account is required. Browser, coding, and Apps setup can wait.
            </p>
            <ModelConnectionChoices onSelect={(kind) => onOpenSettings('model', kind)} />
            <ProductButton variant="secondary" onClick={next}>Check this computer</ProductButton>
          </div>
        ) : current.id === 'ready' ? (
          <div>
            <span className="onboarding-icon" aria-hidden="true"><ProductIcon name="check" size={20} /></span>
            <h2 id="onboarding-title">{checking ? 'Checking readiness' : canStart ? 'Ready to choose a task' : 'Setup can continue later'}</h2>
            <p id="onboarding-detail">
              {checking ? 'Checking the current configuration before showing task choices.' : canStart ? 'Choose what you want to accomplish first. Each task still checks its required access.' : 'Required issues remain visible in Settings → Readiness. Optional capabilities do not block Chat.'}
            </p>
            {error && <p role="alert">{error}</p>}
            {persistenceStatus && <p role="status">{persistenceStatus}</p>}
            {!canStart ? <ProductButton variant="primary" disabled={checking} onClick={() => onOpenSettings(chatReady ? 'runtime' : 'model')}>{chatReady ? 'Review execution readiness' : 'Connect AI for Chat'}</ProductButton> : <div className="onboarding-starters">
              {starterActions.map((starter, starterIndex) => <button key={starter.id} type="button" onClick={() => {
                if (starter.available) onComplete(starter.prompt)
                else if (starter.setup && 'settings' in starter.setup) onOpenSettings(starter.setup.settings)
                else if (starter.setup && 'view' in starter.setup) onOpenApps()
              }}><ProductIcon name={starter.id === 'codebase' ? 'code' : starter.id === 'browser' ? 'browser' : starter.id === 'apps' ? 'apps' : 'search'} /><span><strong>{starter.title}</strong><small>{starter.available ? starter.detail : 'Setup required · open setup'}</small></span>{starterIndex === 0 && starter.available ? <span className="onboarding-recommended">Recommended</span> : null}</button>)}
            </div>}
          </div>
        ) : (
          <div>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'baseline' }}>
              <div><span className="onboarding-icon" aria-hidden="true"><ProductIcon name={({ computer: 'check', ai: 'model', browser: 'browser', coding: 'code', apps: 'apps' } as Record<string, ProductIconName>)[current.id] ?? 'check'} size={18} /></span><h2 id="onboarding-title">{current.title}</h2></div>
              {current.optional ? <span className="onboarding-optional">Optional</span> : null}
            </div>
            {current.id === 'computer' && <DevelopmentPrerequisites />}
            {persistenceStatus && <p role="status">{persistenceStatus}</p>}
            {checking ? <p id="onboarding-detail">Checking…</p> : error ? (
              <div>
                <p id="onboarding-detail" role="alert" className="onboarding-error">What failed: readiness could not be loaded.</p>
                <p>What Aiden knows: {error}</p>
                <ProductButton variant="secondary" onClick={() => { void refresh() }}>Recheck</ProductButton>
              </div>
            ) : readinessItem ? (
              <div>
                <StatusBadge tone={readinessLabel!.tone}>{readinessLabel!.label}</StatusBadge>
                <p id="onboarding-detail">{readinessItem.detail}</p>
                {!complete ? current.id === 'ai' ? <ModelConnectionChoices onSelect={(kind) => onOpenSettings('model', kind)} /> : action() : null}
              </div>
            ) : <p id="onboarding-detail" className="onboarding-warning">Readiness information is unavailable. Open Settings → Readiness and recheck.</p>}
            <div className="onboarding-actions">
              <ProductButton variant="ghost" onClick={back}>Back</ProductButton>
              <ProductButton variant="secondary" onClick={next}>{complete ? 'Continue' : current.optional ? 'Skip for now' : 'Continue and recheck later'}</ProductButton>
            </div>
          </div>
        )}
        <div className="onboarding-actions">
          <ProductButton variant="ghost" onClick={onGuidedStart}>Guided start</ProductButton>
          <ProductButton variant="secondary" disabled={checking} onClick={() => { void refresh() }}>{checking ? 'Checking…' : 'Recheck readiness'}</ProductButton>
          <ProductButton variant="ghost" onClick={onDismiss}>Continue to Workbench</ProductButton>
          <span className="onboarding-optional">Setup can be resumed from Readiness. No account required for local use.</span>
        </div>
      </div>
    </>
  )
}
