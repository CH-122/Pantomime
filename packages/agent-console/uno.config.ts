import {
  defineConfig,
  presetAttributify,
  presetUno,
  transformerDirectives,
  transformerVariantGroup,
} from 'unocss';

/**
 * Console 原子化样式。尺寸优先用 px（如 w-24px），与仓库约定一致。
 */
export default defineConfig({
  presets: [presetUno(), presetAttributify()],
  transformers: [transformerDirectives(), transformerVariantGroup()],
  theme: {
    colors: {
      ink: '#152033',
      muted: '#5a6b7d',
      line: '#c5d2de',
      'line-soft': '#dbe4ec',
      panel: '#ffffff',
      accent: '#1f5fbf',
      'accent-hover': '#174a96',
      'accent-soft': '#e4eefc',
      'accent-ink': '#143a7a',
      danger: '#b42318',
      warn: '#9a3412',
      ok: '#0f6b4c',
    },
    fontFamily: {
      sans: '"IBM Plex Sans", "PingFang SC", "Microsoft YaHei", sans-serif',
      mono: '"IBM Plex Mono", ui-monospace, monospace',
    },
  },
  shortcuts: {
    'ui-page': 'max-w-1100px w-full',
    'ui-h1':
      'm-0 text-28px font-600 tracking--0.02em flex items-center flex-wrap gap-4px',
    'ui-lead': 'mt-8px mb-0 text-muted max-w-56ch',
    'ui-badge':
      'inline-block ml-8px px-8px py-2px rounded-6px bg-accent-soft text-accent-ink text-12px font-500',
    'ui-panel':
      'mt-20px px-18px py-16px border border-line rounded-12px bg-panel shadow-[0_1px_0_rgba(21,32,51,0.04),0_12px_32px_rgba(21,32,51,0.06)]',
    'ui-panel-head':
      'flex justify-between items-center gap-12px flex-wrap mb-12px',
    'ui-btn':
      'inline-flex items-center gap-6px border border-line bg-white rounded-8px px-10px py-6px text-14px text-ink cursor-pointer hover:border-accent disabled:opacity-50 disabled:cursor-not-allowed',
    'ui-btn-primary':
      'ui-btn bg-accent-soft! border-#8fb0e0! text-accent-ink! font-600',
    'ui-tab':
      'ui-btn data-[active=true]:bg-accent-soft data-[active=true]:border-accent data-[active=true]:text-accent-ink',
    'ui-link':
      'text-accent font-500 no-underline hover:text-accent-hover hover:underline',
    'ui-code':
      'font-mono text-12px bg-panel border border-line rounded-4px px-6px py-1px text-accent-ink',
    'ui-alert':
      'mb-12px px-12px py-10px rounded-8px bg-#eef6ff border border-#c9ddf5 text-14px',
    'ui-alert-error': 'ui-alert bg-#fff1f0 border-#f0b4ae text-#8a1f11',
    'ui-table': 'w-full border-collapse text-14px',
    'ui-th': 'text-left px-10px py-8px border-b border-line font-500',
    'ui-td': 'text-left px-10px py-8px border-b border-line align-top',
    'ui-nav-item':
      'flex items-center justify-between gap-8px w-full text-left border border-transparent bg-transparent rounded-8px px-12px py-9px text-ink no-underline transition-colors hover:bg-white/90 hover:border-line-soft',
    'ui-nav-item-active':
      'bg-accent-soft border-#b7cdf2 text-accent-ink font-550',
  },
  safelist: [
    'ui-nav-item',
    'ui-nav-item-active',
    'ui-btn',
    'ui-btn-primary',
    'ui-tab',
  ],
});
