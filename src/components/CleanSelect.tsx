import React, { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown } from 'lucide-react';

export interface CleanSelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

interface CleanSelectProps {
  value: string;
  options: CleanSelectOption[];
  onChange: (value: string) => void;
  disabled?: boolean;
  direction?: 'up' | 'down';
  align?: 'left' | 'right';
  menuWidthClass?: string;
  triggerClassName?: string;
  title?: string;
}

export const CleanSelect: React.FC<CleanSelectProps> = ({
  value,
  options,
  onChange,
  disabled = false,
  direction = 'up',
  align = 'right',
  menuWidthClass = 'min-w-[200px]',
  triggerClassName = '',
  title,
}) => {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const handleOutside = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('keydown', handleKey);
    };
  }, [open]);

  const active = options.find((o) => o.value === value) ?? options[0];

  const posClasses = [
    direction === 'up' ? 'bottom-full mb-1.5' : 'top-full mt-1.5',
    align === 'right' ? 'right-0' : 'left-0',
  ].join(' ');

  return (
    <div ref={rootRef} className="relative inline-flex items-center">
      <button
        type="button"
        disabled={disabled}
        title={title}
        onClick={() => setOpen((v) => !v)}
        className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 transition cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed hover:bg-[#F2F1ED] dark:hover:bg-[#2C2B29] ${triggerClassName}`}
      >
        <span className="truncate">{active?.label ?? value}</span>
        <ChevronDown
          className={`w-3 h-3 opacity-65 shrink-0 transition-transform ${open ? 'rotate-180' : ''}`}
        />
      </button>

      {open && (
        <div
          className={`absolute ${posClasses} ${menuWidthClass} max-h-72 overflow-y-auto rounded-xl border border-[#E6E5E0] dark:border-[#363532] bg-white dark:bg-[#262523] shadow-[0_8px_28px_rgba(0,0,0,0.10)] dark:shadow-[0_10px_32px_rgba(0,0,0,0.45)] py-1 z-50`}
        >
          {options.map((opt) => {
            const selected = opt.value === value;
            return (
              <button
                key={opt.value}
                type="button"
                disabled={opt.disabled}
                onClick={() => {
                  onChange(opt.value);
                  setOpen(false);
                }}
                className={`w-full px-3 py-1.5 text-left text-[12.5px] flex items-center justify-between gap-3 transition cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                  selected
                    ? 'bg-[#F2F1ED] dark:bg-[#32312E] text-[#1F1F1E] dark:text-[#ECEBE4] font-medium'
                    : 'text-[#3D3D3A] dark:text-[#CBCAC2] hover:bg-[#F7F7F5] dark:hover:bg-[#2E2D2A]'
                }`}
              >
                <span className="truncate">{opt.label}</span>
                {selected && (
                  <Check className="w-3.5 h-3.5 text-[#1F1F1E] dark:text-[#ECEBE4] shrink-0" />
                )}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
};
