/**
 * The Models page's access-rate-limits group: the `llm-rate-limit` plugin's
 * live limits — one enable switch and two numeric caps — staged over the
 * shared configuration form and saved together. The page registers this
 * group only while the Host serves the rate limiter's namespace, so a
 * deployment without the plugin shows no trace of it.
 */

import { useCallback, useSyncExternalStore } from 'react'
import type { ReactNode } from 'react'
import { SettingsForm, SettingsValueField, Switch } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { SettingsFormLabels } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { en } from './locales.ts'
import type { RateLimitCardFace, RateLimitCardState } from './rate-limit-card-controller.ts'
import css from './RateLimitCard.module.css'

/** Registration-side dependencies of {@link RateLimitCard}. */
export interface RateLimitInjected {
  /** The staged form over the rate limiter's namespace. */
  face: RateLimitCardFace
  /** Group copy. */
  t: (key: keyof typeof en) => string
}

/** Props the renderer binds for the group. */
export type RateLimitCardProps =
  PropsRuntime<'settings.models.footer'>
  & InjectFace<RateLimitInjected>

/** The form frame's copy, read from the Models page's dictionary. */
function formLabels(t: (key: keyof typeof en) => string): SettingsFormLabels {
  return {
    unavailable: t('rateLimitUnavailable'),
    readOnly: t('rateLimitReadOnly'),
    saveFailed: t('rateLimitSaveFailed'),
    save: t('rateLimitSave'),
    saving: t('rateLimitSaving'),
  }
}

/**
 * Render the access-rate-limits group.
 * @param props - the group's form face and its copy.
 * @returns the group, or null while the shell has not injected yet.
 */
export function RateLimitCard(props: RateLimitCardProps): ReactNode {
  const { face, t } = props
  const store = face?.hooks?.rateLimitCard
  if (face === undefined || t === undefined || store === undefined) return null
  const state: RateLimitCardState = useSyncExternalStore(
    store.subscribe,
    store.getSnapshot as () => RateLimitCardState | undefined,
    store.getSnapshot as () => RateLimitCardState | undefined,
  ) as RateLimitCardState
  const toggle = useCallback((checked: boolean) => { face.toggleEnabled(checked) }, [face])
  const editConcurrent = useCallback((text: string) => { face.edit('maxConcurrentRequests', text) }, [face])
  const resetConcurrent = useCallback(() => { face.resetField('maxConcurrentRequests') }, [face])
  const editInterval = useCallback((text: string) => { face.edit('minIntervalMs', text) }, [face])
  const resetInterval = useCallback(() => { face.resetField('minIntervalMs') }, [face])
  return (
    <section className={css.group}>
      <h3 className={css.groupTitle}>{t('rateLimitTitle')}</h3>
      <p className={css.groupIntro}>{t('rateLimitDescription')}</p>
      <SettingsForm labels={formLabels(t)} state={state} onSave={face.save} onDiscard={face.discard}>
        <div className={css.switchRow}>
          <Switch
            checked={state.enabled}
            disabled={!state.writable}
            label={t('rateLimitEnabled')}
            onChange={toggle}
          />
        </div>
        <SettingsValueField
          id="settings-models-rate-limit-concurrent"
          label={t('rateLimitMaxConcurrent')}
          hint={t('rateLimitMaxConcurrentHint')}
          overriddenLabel={t('rateLimitOverridden')}
          resetLabel={t('rateLimitReset')}
          invalidLabel={t('rateLimitInvalidNumber')}
          numeric
          disabled={!state.writable}
          {...state.maxConcurrentRequests}
          onEdit={editConcurrent}
          onReset={resetConcurrent}
        />
        <SettingsValueField
          id="settings-models-rate-limit-interval"
          label={t('rateLimitMinInterval')}
          hint={t('rateLimitMinIntervalHint')}
          overriddenLabel={t('rateLimitOverridden')}
          resetLabel={t('rateLimitReset')}
          invalidLabel={t('rateLimitInvalidNumber')}
          numeric
          disabled={!state.writable}
          {...state.minIntervalMs}
          onEdit={editInterval}
          onReset={resetInterval}
        />
      </SettingsForm>
    </section>
  )
}
