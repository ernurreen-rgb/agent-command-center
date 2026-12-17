import React, { useEffect, useState } from 'react';
import { Image as ImageIcon, X } from 'lucide-react';
import type { AttachmentItem } from '../types';

const MAX_DATA_URL_CACHE = 60;
const dataUrlCache = new Map<string, string>();

function setCachedDataUrl(filePath: string, dataUrl: string): void {
  if (dataUrlCache.has(filePath)) {
    dataUrlCache.delete(filePath);
  }
  dataUrlCache.set(filePath, dataUrl);
  while (dataUrlCache.size > MAX_DATA_URL_CACHE) {
    const oldest = dataUrlCache.keys().next().value;
    if (oldest !== undefined) dataUrlCache.delete(oldest);
    else break;
  }
}

export function primeAttachmentPreview(filePath: string, dataUrl: string): void {
  setCachedDataUrl(filePath, dataUrl);
}

export function useAttachmentDataUrl(filePath: string): string | null {
  const [url, setUrl] = useState<string | null>(() => dataUrlCache.get(filePath) ?? null);

  useEffect(() => {
    let active = true;
    const cached = dataUrlCache.get(filePath);
    if (cached) {
      setCachedDataUrl(filePath, cached);
      setUrl(cached);
      return;
    }
    void window.commandCenter.readAttachmentDataUrl(filePath).then((res) => {
      if (active && res) {
        setCachedDataUrl(filePath, res);
        setUrl(res);
      }
    });
    return () => {
      active = false;
    };
  }, [filePath]);

  return url;
}

interface AttachmentThumbProps {
  attachment: AttachmentItem;
  size?: 'sm' | 'md';
  onRemove?: () => void;
  onOpen?: (attachment: AttachmentItem) => void;
}

export const AttachmentThumb: React.FC<AttachmentThumbProps> = ({
  attachment,
  size = 'md',
  onRemove,
  onOpen,
}) => {
  const dataUrl = useAttachmentDataUrl(attachment.path);
  const dims = size === 'sm' ? 'w-14 h-14' : 'w-24 h-20';

  return (
    <div className="group relative inline-block">
      <button
        type="button"
        onClick={() => onOpen?.(attachment)}
        title={attachment.name}
        className={`${dims} rounded-lg overflow-hidden border border-[#E2E1DC] dark:border-[#3A3935] bg-[#F7F7F5] dark:bg-[#262523] flex items-center justify-center cursor-pointer hover:opacity-95 transition`}
      >
        {dataUrl ? (
          <img
            src={dataUrl}
            alt={attachment.name}
            className="w-full h-full object-cover"
          />
        ) : (
          <ImageIcon className="w-5 h-5 text-[#9B9A93]" />
        )}
      </button>

      {onRemove && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onRemove();
          }}
          title="Убрать скриншот"
          className="absolute -top-1.5 -right-1.5 w-5 h-5 rounded-full bg-[#1F1F1E] text-white dark:bg-[#ECEBE4] dark:text-[#1F1F1E] flex items-center justify-center shadow-sm opacity-90 hover:opacity-100 cursor-pointer"
        >
          <X className="w-3 h-3" />
        </button>
      )}
    </div>
  );
};

interface ImageLightboxProps {
  attachment: AttachmentItem;
  onClose: () => void;
}

export const ImageLightbox: React.FC<ImageLightboxProps> = ({ attachment, onClose }) => {
  const dataUrl = useAttachmentDataUrl(attachment.path);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div
      onClick={onClose}
      className="fixed inset-0 z-50 bg-black/70 backdrop-blur-xs flex items-center justify-center p-8"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="relative max-w-[90vw] max-h-[88vh] flex flex-col items-center gap-2"
      >
        <div className="w-full flex items-center justify-between text-xs text-white/85 px-1">
          <span className="truncate max-w-[70vw] font-code">{attachment.name}</span>
          <button
            onClick={onClose}
            className="p-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-white cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {dataUrl && (
          <img
            src={dataUrl}
            alt={attachment.name}
            className="max-w-[88vw] max-h-[80vh] rounded-xl border border-white/15 shadow-2xl object-contain bg-[#141413]"
          />
        )}
      </div>
    </div>
  );
};
