/**
 * Stages the `llm-rate-limit` group's edits: the enable switch and the two
 * live numeric limits, saved together through the shared configuration form.
 */

import {
  SettingsFormModel, settingsNumberField,
  type SettingsFieldSpec, type SettingsFieldState, type SettingsFormActions, type SettingsFormShell, type SettingsFormScope,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'

/**
 * Namespace of the rate limiter's user-owned settings. Spelled here rather
 * than imported: a client package must not depend on a Host package.
 */
export const LLM_RATE_LIMIT_NS = 'llm-rate-limit'

/** The rate-limiter fields this group edits; the Host section carries only these. */
export interface RateLimitSettings {
  /** Master switch; off is a direct passthrough on the Host. */
  enabled?: boolean
  /** Simultaneous model requests in flight (1–8). */
  maxConcurrentRequests?: number
  /** Minimum spacing between two request starts in ms (0–60000). */
  minIntervalMs?: number
}

/** Controls this group edits. */
export type RateLimitCardField = 'enabled' | 'maxConcurrentRequests' | 'minIntervalMs'

/** What the rate-limit group renders. */
export interface RateLimitCardState extends SettingsFormShell {
  /** The staged-or-stored switch, read as its draft text. */
  enabled: boolean
  /** Whether saving would leave a user-layer entry for the switch. */
  enabledOverridden: boolean
  /** Concurrent-request cap. */
  maxConcurrentRequests: SettingsFieldState
  /** Minimum interval in milliseconds. */
  minIntervalMs: SettingsFieldState
}

/** The registration-side face the group's slot entry injects. */
export interface RateLimitCardFace extends SettingsFormActions {
  hooks: {
    /** Group snapshot bound by the renderer as useRateLimitCard. */
    rateLimitCard: SnapshotStore<RateLimitCardState>
  }
  /** Stage the switch; a value equal to the composed one clears the override. */
  toggleEnabled: (checked: boolean) => void
}

/** The switch as a staged text field: the draft is the word the toggle writes. */
const enabledSpec: SettingsFieldSpec = {
  field: 'enabled',
  format: value => value === true ? 'true' : 'false',
  parse: (text) => {
    if (text === 'true') return { kind: 'set', value: true }
    if (text === 'false') return { kind: 'set', value: false }
    return undefined
  },
}

/** A whole-number field restricted to `min`–`max`; empty clears the override. */
function boundedIntField(field: string, min: number, max: number): SettingsFieldSpec {
  return {
    ...settingsNumberField(field),
    parse: (text) => {
      if (text.trim() === '') return { kind: 'clear' }
      const value = Number(text.trim())
      return Number.isInteger(value) && value >= min && value <= max ? { kind: 'set', value } : undefined
    },
  }
}

/** Bridges the `llm-rate-limit` scope onto the group's staged form. */
export class RateLimitCardController {
  private readonly form: SettingsFormModel<RateLimitSettings>
  private readonly store: SnapshotStore<RateLimitCardState>

  /** @param scope - the bound settings scope for the `llm-rate-limit` namespace. */
  constructor(private readonly scope: SettingsFormScope<RateLimitSettings>) {
    this.form = new SettingsFormModel(scope, [
      enabledSpec,
      boundedIntField('maxConcurrentRequests', 1, 8),
      boundedIntField('minIntervalMs', 0, 60_000),
    ])
    this.store = this.form.bind(() => this.projection())
  }

  private projection(): RateLimitCardState {
    return {
      ...this.form.shell(),
      enabled: this.form.field('enabled').text === 'true',
      enabledOverridden: this.form.field('enabled').overridden,
      maxConcurrentRequests: this.form.field('maxConcurrentRequests'),
      minIntervalMs: this.form.field('minIntervalMs'),
    }
  }

  /**
   * Build the face the group's slot registration injects.
   * @returns the group's snapshot and its form actions.
   */
  inject(): RateLimitCardFace {
    return { hooks: { rateLimitCard: this.store }, ...this.form.actions(), toggleEnabled: checked => this.toggle(checked) }
  }

  /**
   * Stage the switch. A target equal to the composed one clears the override,
   * so the deployment default keeps applying instead of being copied.
   */
  private toggle(checked: boolean): void {
    const base = (this.scope.getSnapshot().base as RateLimitSettings | undefined)?.enabled ?? false
    if (checked === base) this.form.actions().resetField('enabled')
    else this.form.actions().edit('enabled', checked ? 'true' : 'false')
  }

  /** Release accepted-value subscriptions. */
  dispose(): void { this.form.dispose() }
}
