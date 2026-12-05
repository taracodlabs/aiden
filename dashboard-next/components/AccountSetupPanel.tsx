'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { accountAction, loadCommercialStatus, managedAccountAction, loadManagedTestOverview, managedPlanLabel, runTask, type ManagedTestOverview } from '../lib/aidenClient'
import { safeAccountPortal } from '../../core/v4/product/accountPortal'
import type { AccountClientState } from '../../core/v4/product/accountContract'

export function SubscriptionPlans({ portal }: { portal: string | null }) {
  return <div className="commercial-plans" aria-label="Subscription plans">
    <article><h3>Free</h3><p>$0 / month</p><p>Local models and customer-owned API access.</p></article>
    <article><h3>Pro</h3><p>$19 USD / month</p><p>Managed inference with a capped included allowance when available.</p></article>
    <article><h3>Pro Plus</h3><p>$29 USD / month</p><p>A higher capped Managed inference allowance when available.</p></article>
    {portal && <a className="nav-btn" href={portal} target="_blank" rel="noopener noreferrer">{portal.startsWith('https://127.0.0.1:') ? 'Open TEST checkout and billing' : 'Open account portal'}</a>}
  </div>
}

export function AccountSetupPanel({ showPlans = false }: { showPlans?: boolean }) {
  const [portal, setPortal] = useState<string | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [connection, setConnection] = useState<AccountClientState | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const alive = useRef(true)
  const pending = useRef(false)
  const run = useCallback(async (action: 'status' | 'begin' | 'disconnect') => {
    if (pending.current) return
    pending.current = true; setBusy(true); setError(null)
    try {
      const value = await accountAction(action)
      if (alive.current) {
        setConnection(value)
        const origin = safeAccountPortal(value.portal)
        if (origin) setPortal(origin)
        window.dispatchEvent(new CustomEvent('aiden-account-changed', { detail: value }))
      }
    } catch { if (alive.current) setError('Account connection could not be checked. Retry or use the account portal. Local use is unaffected.') }
    finally { pending.current = false; if (alive.current) setBusy(false) }
  }, [])
  useEffect(() => {
    alive.current = true
    let current = true
    void loadCommercialStatus().then(value => {
      if (current) setPortal(safeAccountPortal(value && typeof value === 'object' && 'accountUrl' in value ? value.accountUrl : null))
    }).catch(() => {}).finally(() => { if (current) setLoaded(true) })
    void run('status')
    return () => { current = false; alive.current = false }
  }, [run])
  useEffect(() => {
    if (connection?.state !== 'pending' || error || busy) return
    const timer = setTimeout(() => { void run('status') }, 5000)
    return () => clearTimeout(timer)
  }, [connection, error, busy, run])
  const userCode = connection?.state === 'pending' && /^[A-F0-9]{10}$/.test(connection.userCode ?? '') ? connection.userCode : null
  return <section className="account-setup-panel" aria-label="Aiden account">
    <h3>Your Aiden account <span className="onboarding-optional">Optional for local use</span></h3>
    <p>Use verified email for your account and hosted services. Product-news emails are a separate choice. Signing in does not upload your local conversations, files or model credentials.</p>
    {showPlans && <SubscriptionPlans portal={portal} />}
    {portal && <ManagedConnection portal={portal} />}
    {!loaded ? <p role="status">Checking account setup…</p> : portal ? <>
      <div className="onboarding-actions">
        {connection?.state === 'linked' ? <p role="status">{error ? 'Previously linked' : 'Account linked'}: {connection.account?.email}</p>
          : <button className="aiden-button aiden-button-primary" type="button" disabled={busy || connection?.state === 'pending'} onClick={() => void run('begin')}>Link this installation</button>}
        <a className="aiden-button aiden-button-secondary" href={userCode ? `${portal}/#connect=${userCode}` : portal} target="_blank" rel="noopener noreferrer">{userCode ? 'Review and allow in browser' : 'Sign in or create an account'}</a>
        <button className="aiden-button aiden-button-secondary" type="button" disabled={busy} onClick={() => void run('status')}>Refresh account status</button>
        {['pending','linked'].includes(connection?.state ?? '') && <button className="aiden-button aiden-button-secondary" type="button" disabled={busy} onClick={() => void run('disconnect')}>{connection?.state === 'pending' ? 'Cancel connection' : 'Disconnect account'}</button>}
      </div>
      {userCode && <p role="status">Confirm this code: <strong>{userCode}</strong>. Only approve the request you started. Waiting for your approval…</p>}
      {connection && ['denied','expired','revoked'].includes(connection.state) && <p role="status">Connection {connection.state}. You can start again.</p>}
      {error && <p role="alert">{error}</p>}
      <p className="onboarding-optional">Opens {new URL(portal).hostname}. Account sign-in does not activate Pro or change your selected model.</p>
      <p><a href={`${portal}/#privacy`} target="_blank" rel="noopener noreferrer">Manage email preferences, export or delete your hosted account</a>. Local Aiden conversations and files stay on this computer. Disconnecting an installation does not delete your account.</p>
    </> : <p role="status">Account sign-in is not enabled for this installation yet. You can continue locally; this does not block model setup or your work.</p>}
  </section>
}

function ManagedConnection({ portal }: { portal: string }) {
  const [state, setState] = useState<AccountClientState | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  const run = useCallback(async (action: 'status' | 'begin' | 'disconnect') => {
    setError(false); setBusy(true)
    try { setState(await managedAccountAction(action)) }
    catch { if (action !== 'status') setError(true) }
    finally { setBusy(false) }
  }, [])
  useEffect(() => { void run('status') }, [run])
  useEffect(() => {
    if (state?.state !== 'pending' || busy) return
    const timer = setTimeout(() => void run('status'), 5000)
    return () => clearTimeout(timer)
  }, [busy, run, state?.state])
  if (!state || !state.portal || safeAccountPortal(state.portal) !== portal) return null
  const code = state.state === 'pending' && /^[A-F0-9]{10}$/.test(state.userCode ?? '') ? state.userCode : null
  return <div className="onboarding-actions" aria-label="Managed TEST">
    <h4>Managed TEST</h4>
    {state.state === 'linked' ? <p role="status">Spending connection linked</p>
      : <button type="button" className="aiden-button aiden-button-secondary" disabled={busy || !!code} onClick={() => void run('begin')}>Connect Managed spending</button>}
    {code && <a href={portal + '/#connect=' + code} target="_blank" rel="noopener noreferrer">Review spending consent for {code}</a>}
    {state.state === 'linked' && <><a href={portal} target="_blank" rel="noopener noreferrer">Manage TEST billing</a><ManagedTestChat /></>}
    {(state.state === 'linked' || !!code) && <button type="button" className="aiden-button aiden-button-secondary" disabled={busy} onClick={() => void run('disconnect')}>Disconnect Managed spending</button>}
    {error && <p role="alert">Managed connection could not be changed.</p>}
  </div>
}

function ManagedTestChat() {
  const [overview, setOverview] = useState<ManagedTestOverview | null>(null)
  const [route, setRoute] = useState('')
  const [payment, setPayment] = useState('')
  const [message, setMessage] = useState('')
  const [outcome, setOutcome] = useState('')
  const [reply, setReply] = useState('')
  const [busy, setBusy] = useState(false)
  const refresh = useCallback(async () => {
    try {
      const value = await loadManagedTestOverview()
      setOverview(value)
      window.dispatchEvent(new CustomEvent('aiden-plan-changed', { detail: managedPlanLabel(value) }))
    }
    catch { setOverview(null); setOutcome('Managed TEST usage is unavailable.') }
  }, [])
  useEffect(() => {
    void refresh()
    const check = () => { if (document.visibilityState === 'visible') void refresh() }
    const poll = window.setInterval(check, 20_000)
    window.addEventListener('focus', check)
    return () => { clearInterval(poll); window.removeEventListener('focus', check) }
  }, [refresh])
  const routes = overview?.routes.filter(item => item.qualification === 'test_fixture') ?? []
  return <form aria-label="Managed TEST chat" onSubmit={async event => {
    event.preventDefault()
    if (busy || !route || !message.trim()) return
    setBusy(true); setOutcome('Queued'); setReply('')
    try {
      await runTask(message.trim(), {
        onError: setOutcome,
        onReply: chunk => setReply(value => value + chunk),
        onReplySnapshot: setReply,
        onDone: result => setOutcome(result.status ?? 'Completed'),
      }, {}, { managedRouteId: route, managedPaymentId: payment || undefined })
    } finally { setBusy(false); await refresh() }
  }}>
    {overview && <div>
      <p><strong>{managedPlanLabel(overview)} · TEST</strong></p>
      {overview.subscription?.status && <p>Payment status {overview.subscription.status.replaceAll('_', ' ')}</p>}
      {overview.subscription?.periodEnd && <p>Paid period ends {new Date(overview.subscription.periodEnd).toLocaleDateString()}</p>}
    </div>}
    <p>Available TEST credits: {overview?.balance.available ?? 'Loading'}</p>
    {overview?.funding && <p>Included credits remaining {overview.funding.includedAvailable}</p>}
    <label>TEST model <select value={route} onChange={event => setRoute(event.target.value)} disabled={busy}>
      <option value="">Select a model</option>
      {routes.map(item => <option key={item.id} value={item.id}>{item.profile} · {item.model}</option>)}
    </select></label>
    {!!overview?.funding?.prepaid.length && <label>TEST funding <select value={payment} onChange={event => setPayment(event.target.value)} disabled={busy}>
      <option value="">Included credits</option>
      {overview.funding.prepaid.map(item => <option key={item.paymentId} value={item.paymentId}>{item.availableCredits} prepaid credits · expires {new Date(item.expiresAt).toLocaleDateString()}</option>)}
    </select></label>}
    <label>TEST prompt <input value={message} onChange={event => setMessage(event.target.value)} required disabled={busy} /></label>
    <button className="aiden-button aiden-button-secondary" type="submit" disabled={busy || !route}>Run TEST chat</button>
    <button className="aiden-button aiden-button-secondary" type="button" disabled={busy} onClick={() => void refresh()}>Refresh TEST usage</button>
    <p role="status">{outcome}</p>
    {reply && <p>{reply}</p>}
    <details><summary>Settled usage</summary><ul>{overview?.receipts.map(receipt =>
      <li key={receipt.callId}>{receipt.model} · {receipt.creditsConsumed} credits{receipt.inputTokens !== undefined && receipt.outputTokens !== undefined ? ` · ${receipt.inputTokens} input / ${receipt.outputTokens} output tokens` : ''}{receipt.settledAt ? ` · ${new Date(receipt.settledAt).toLocaleString()}` : ''}</li>)}</ul></details>
  </form>
}
