/** Status chip shared by the upload queue and the recipe list. */

export type ChipState = 'waiting' | 'uploading' | 'processing' | 'ready' | 'failed' | 'deleted';

const LABELS: Record<ChipState, string> = {
  waiting: 'waiting',
  uploading: 'uploading',
  processing: 'processing',
  ready: 'ready',
  failed: 'failed',
  deleted: 'deleted',
};

export default function StatusChip({ state }: { state: ChipState }) {
  return (
    <span className={`chip chip-${state}`}>
      {LABELS[state]}
      {state === 'processing' || state === 'uploading' ? <span className="spinner" aria-hidden="true" /> : null}
    </span>
  );
}
