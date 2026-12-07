import { Dialog } from "./Dialog";

export interface SampleModalProps {
  isOpen: boolean;
  onClose: () => void;
  model: string;
  sample?: {
    content?: string;
    thinking?: string;
    has_thinking?: boolean;
  } | null;
}

export function SampleModal({ isOpen, onClose, model, sample }: SampleModalProps) {
  if (!isOpen) return null;

  const thinking = sample?.thinking || "";
  const hasThinking = !!sample?.has_thinking;
  const content = sample?.content || "";

  return (
    <Dialog
      id="sample-overlay"
      isOpen={isOpen}
      onClose={onClose}
      title={model || "模型回應樣本"}
      className="modal-panel--wide"
      footer={
        <button
          id="sample-close-btn"
          type="button"
          class="btn btn-ghost"
          onClick={onClose}
        >
          關閉
        </button>
      }
    >
      <div id="sample-content" class="modal-body-inner">
        {(thinking || hasThinking) && (
          <div class="sample-block">
            <div class="sample-block-label">Thinking</div>
            <pre class="sample-pre">
              {thinking ? thinking : <span class="na">（思考已發生，但內容未公開）</span>}
            </pre>
          </div>
        )}
        <div class="sample-block">
          <div class="sample-block-label">Content</div>
          <pre class="sample-pre">
            {content ? content : <span class="na">（空）</span>}
          </pre>
        </div>
      </div>
    </Dialog>
  );
}
