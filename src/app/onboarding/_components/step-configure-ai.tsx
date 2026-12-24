'use client'

import { useState, useEffect } from 'react'
import { Brain, Sparkles, ChevronDown, GitPullRequest, CheckCircle2, Loader2 } from 'lucide-react'
import type { RoiFocus } from '@/lib/types/database'

type AutomationLevel = 'roadmap' | 'roadmap_implement'

type ProductContextData = {
  description: string
  target_users: string
  features: string
  priority_suggestion: string
}

type StepConfigureAiProps = {
  roiFocus: RoiFocus
  setRoiFocus: (v: RoiFocus) => void
  autoImplement: boolean
  setAutoImplement: (v: boolean) => void
  riskThreshold: number
  setRiskThreshold: (v: number) => void
  productContext: ProductContextData | null
  analyzingContext: boolean
  productDescription: string
  setProductDescription: (value: string) => void
  targetUsers: string
  setTargetUsers: (value: string) => void
  currentFeatures: string
  setCurrentFeatures: (value: string) => void
  canAutoImplement: boolean
}

type PriorityOption = {
  value: string
  label: string
}

const priorityOptions: PriorityOption[] = [
  { value: 'bugs', label: 'Fix bugs and improve stability' },
  { value: 'ux', label: 'Improve usability and UX' },
  { value: 'features', label: 'Add new features' },
  { value: 'retention', label: 'Improve retention' },
  { value: 'revenue', label: 'Increase revenue' },
  { value: 'reach', label: 'Increase reach/traffic' },
  { value: 'balanced', label: 'Balanced (all of the above)' },
]

type AutomationOption = {
  value: AutomationLevel
  title: string
  description: string
  icon: React.ReactNode
}

const automationOptions: AutomationOption[] = [
  {
    value: 'roadmap',
    title: 'Roadmap only (start here)',
    description: 'AI generates your roadmap. You decide what to build.',
    icon: <Brain size={18} style={{ color: '#6366f1' }} />,
  },
  {
    value: 'roadmap_implement',
    title: 'Roadmap + one-click implement',
    description: 'AI creates PRs when you click "Implement." You review and merge.',
    icon: <GitPullRequest size={18} style={{ color: '#6366f1' }} />,
  },
]

function mapAutomationToProps(level: AutomationLevel): {
  autoImplement: boolean
} {
  switch (level) {
    case 'roadmap':
      return { autoImplement: false }
    case 'roadmap_implement':
      return { autoImplement: true }
  }
}

function mapPropsToAutomation(autoImplement: boolean): AutomationLevel {
  return autoImplement ? 'roadmap_implement' : 'roadmap'
}

export function StepConfigureAi({
  roiFocus,
  setRoiFocus,
  autoImplement,
  setAutoImplement,
  riskThreshold,
  setRiskThreshold,
  productContext,
  analyzingContext,
  productDescription,
  setProductDescription,
  targetUsers,
  setTargetUsers,
  currentFeatures,
  setCurrentFeatures,
  canAutoImplement,
}: StepConfigureAiProps) {
  const [priority, setPriority] = useState('balanced')
  const [automationLevel, setAutomationLevel] = useState<AutomationLevel>(
    mapPropsToAutomation(autoImplement)
  )
  // The "Pre-filled" badge shows once product context has arrived. The wizard
  // only ever sets productContext from null to a value, so this is derived
  // from the prop instead of being mirrored into state by an effect.
  const preFilled = Boolean(productContext)

  // When product context arrives, adopt its suggested priority unless the
  // user already picked one. This component's own state is adjusted while
  // rendering; the wizard's copy (roiFocus) is synced in the effect below.
  const [appliedContext, setAppliedContext] = useState<ProductContextData | null>(null)
  if (productContext && productContext !== appliedContext) {
    setAppliedContext(productContext)
    if (priority === 'balanced' && productContext.priority_suggestion) {
      setPriority(productContext.priority_suggestion)
    }
  }

  // Auto-populate the wizard's fields when product context arrives from background analysis
  useEffect(() => {
    if (productContext) {
      if (!productDescription) setProductDescription(productContext.description)
      if (!targetUsers) setTargetUsers(productContext.target_users)
      if (!currentFeatures) setCurrentFeatures(productContext.features)
      // `priority` equals the suggestion here exactly when the suggestion was
      // adopted above (or the user had already picked that same value, in
      // which case roiFocus already matches and this is a no-op).
      if (productContext.priority_suggestion && priority === productContext.priority_suggestion) {
        setRoiFocus(productContext.priority_suggestion as RoiFocus)
      }
    }
    // Only run when productContext changes, not on every field edit
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [productContext])

  const handleAutomationChange = (level: AutomationLevel) => {
    setAutomationLevel(level)
    const mapped = mapAutomationToProps(level)
    setAutoImplement(mapped.autoImplement)
  }

  // Map priority to roiFocus — the value is stored directly as RoiFocus
  const handlePriorityChange = (val: string) => {
    setPriority(val)
    setRoiFocus(val as RoiFocus)
  }

  // Unused but kept for prop interface compatibility
  void riskThreshold
  void setRiskThreshold
  void roiFocus

  return (
    <div>
      {/* Header */}
      <div className="flex items-center gap-3 mb-5">
        <div
          className="flex items-center justify-center w-10 h-10 rounded-xl"
          style={{ backgroundColor: '#eef2ff' }}
        >
          <Sparkles size={20} style={{ color: '#6366f1' }} />
        </div>
        <div>
          <h2
            className="text-lg font-semibold"
            style={{ color: '#1a1a2e' }}
          >
            Configure your AI PM
          </h2>
          <p className="text-sm" style={{ color: '#6b6560' }}>
            Tell the AI about your product. Everything here can be changed later.
          </p>
        </div>
      </div>

      {/* Pre-filled badge or loading indicator */}
      {analyzingContext && (
        <div
          className="flex items-center gap-2 mb-3 px-3 py-2 rounded-xl"
          style={{ backgroundColor: '#f5f3ef' }}
        >
          <Loader2 size={14} className="animate-spin" style={{ color: '#6b6560' }} />
          <span className="text-xs" style={{ color: '#6b6560' }}>
            Analyzing your product...
          </span>
        </div>
      )}
      {preFilled && !analyzingContext && (
        <div
          className="flex items-center gap-2 mb-3 px-3 py-2 rounded-xl"
          style={{ backgroundColor: '#ecfdf5' }}
        >
          <CheckCircle2 size={14} style={{ color: '#059669' }} />
          <span className="text-xs font-medium" style={{ color: '#059669' }}>
            Pre-filled from your codebase
          </span>
        </div>
      )}

      {/* Product description */}
      <div
        className="rounded-xl border p-5"
        style={{ borderColor: '#e8e4de', backgroundColor: '#ffffff' }}
      >
        <div className="mb-4">
          <label
            className="block text-sm font-medium mb-1.5"
            style={{ color: '#1a1a2e' }}
          >
            What does your product do?
          </label>
          <textarea
            rows={2}
            value={productDescription}
            onChange={(e) => setProductDescription(e.target.value)}
            className="w-full px-3 py-2.5 rounded-xl border text-sm outline-none resize-y"
            style={{
              borderColor: '#e8e4de',
              color: '#1a1a2e',
              backgroundColor: '#ffffff',
            }}
            placeholder="A study tool for oral board exams with flashcards, quizzes, and an AI companion."
          />
        </div>

        {/* Target users */}
        <div className="mb-4">
          <label
            className="block text-sm font-medium mb-1.5"
            style={{ color: '#1a1a2e' }}
          >
            Who are your users?
          </label>
          <input
            type="text"
            value={targetUsers}
            onChange={(e) => setTargetUsers(e.target.value)}
            className="w-full px-3 py-2.5 rounded-xl border text-sm outline-none"
            style={{
              borderColor: '#e8e4de',
              color: '#1a1a2e',
              backgroundColor: '#ffffff',
            }}
            placeholder="Residents studying for oral board exams"
          />
        </div>

        {/* Current features */}
        <div className="mb-4">
          <label
            className="block text-sm font-medium mb-1.5"
            style={{ color: '#1a1a2e' }}
          >
            Current features
          </label>
          <input
            type="text"
            value={currentFeatures}
            onChange={(e) => setCurrentFeatures(e.target.value)}
            className="w-full px-3 py-2.5 rounded-xl border text-sm outline-none"
            style={{
              borderColor: '#e8e4de',
              color: '#1a1a2e',
              backgroundColor: '#ffffff',
            }}
            placeholder="Flashcards, quizzes, PDF reader, chat, progress tracking"
          />
        </div>

        {/* Priority dropdown */}
        <div className="mb-0">
          <label
            className="block text-sm font-medium mb-1.5"
            style={{ color: '#1a1a2e' }}
          >
            What matters most right now?
          </label>
          <div className="relative">
            <select
              value={priority}
              onChange={(e) => handlePriorityChange(e.target.value)}
              className="w-full px-3 py-2.5 rounded-xl border text-sm outline-none appearance-none pr-10"
              style={{
                borderColor: '#e8e4de',
                color: '#1a1a2e',
                backgroundColor: '#ffffff',
              }}
            >
              {priorityOptions.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
            <ChevronDown
              size={16}
              className="absolute right-3 top-1/2 -translate-y-1/2 pointer-events-none"
              style={{ color: '#6b6560' }}
            />
          </div>
          <p className="text-xs mt-1" style={{ color: '#6b6560' }}>
            Biases ROI scoring toward your priority.
          </p>
        </div>
      </div>

      {/* Automation level */}
      <div className="mt-5">
        <p
          className="text-xs font-semibold uppercase tracking-wider mb-3"
          style={{ color: '#6b6560' }}
        >
          Automation level
        </p>
        <div className="space-y-2.5">
          {automationOptions.map((opt) => {
            const selected = automationLevel === opt.value
            const disabled = opt.value === 'roadmap_implement' && !canAutoImplement
            return (
              <button
                key={opt.value}
                type="button"
                disabled={disabled}
                onClick={() => handleAutomationChange(opt.value)}
                className="flex items-start gap-3 w-full p-4 rounded-xl border text-left transition-all disabled:cursor-not-allowed disabled:opacity-55"
                style={{
                  borderColor: selected ? '#6366f1' : '#e8e4de',
                  backgroundColor: selected ? '#fafaff' : '#ffffff',
                  boxShadow: selected ? '0 0 0 1px #6366f1' : 'none',
                }}
              >
                <div className="mt-0.5 shrink-0">
                  <div
                    className="w-4 h-4 rounded-full border-2 flex items-center justify-center"
                    style={{
                      borderColor: selected ? '#6366f1' : '#d1d5db',
                    }}
                  >
                    {selected && (
                      <div
                        className="w-2 h-2 rounded-full"
                        style={{ backgroundColor: '#6366f1' }}
                      />
                    )}
                  </div>
                </div>
                <div
                  className="flex items-center justify-center w-8 h-8 rounded-lg shrink-0"
                  style={{
                    backgroundColor: selected ? '#eef2ff' : '#f5f3ef',
                  }}
                >
                  {opt.icon}
                </div>
                <div>
                  <p
                    className="text-sm font-medium"
                    style={{ color: '#1a1a2e' }}
                  >
                    {opt.title}
                  </p>
                  <p
                    className="text-xs mt-0.5"
                    style={{ color: '#6b6560' }}
                  >
                    {opt.description}{disabled ? ' Upgrade to Pro to enable this.' : ''}
                  </p>
                </div>
              </button>
            )
          })}
        </div>

      </div>
    </div>
  )
}
