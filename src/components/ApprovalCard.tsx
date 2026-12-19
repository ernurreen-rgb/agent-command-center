import React, { useState } from 'react';
import { Check, X } from 'lucide-react';
import { AGENT_META, type ApprovalRequest } from '../types';

interface ApprovalCardProps {
  approval: ApprovalRequest;
  onResolve: (approvalId: string, option: string, comment: string) => void | Promise<void>;
}

export const ApprovalCard: React.FC<ApprovalCardProps> = React.memo(({ approval, onResolve }) => {
  const [comment, setComment] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const authorMeta = AGENT_META[approval.author];

  const handleChoose = async (opt: string) => {
    setSubmitting(true);
    try {
      await onResolve(approval.id, opt, comment);
    } finally {
      setSubmitting(false);
    }
  };

  if (approval.status !== 'pending') {
    return (
      <div className="rounded-xl border border-[#E6E4DC] dark:border-[#363532] bg-[#F5F4EF] dark:bg-[#2C2B29] px-3.5 py-2.5 flex items-center justify-between gap-3 text-xs text-[#73726C] dark:text-[#96958D]">
        <div className="flex items-center gap-2 min-w-0">
          {approval.status === 'resolved' && !(approval.kind === 'pipeline_acceptance' && approval.selectedOption === approval.options[1]) ? (
            <Check className="w-3.5 h-3.5 text-[#3D8B68] shrink-0" />
          ) : (
            <X className="w-3.5 h-3.5 text-[#9B9A93] shrink-0" />
          )}
          <span className="truncate">
            Решение по «<span className="text-[#141413] dark:text-[#ECEBE4]">{approval.title}</span>»:
          </span>
          <span className="font-medium text-[#141413] dark:text-[#ECEBE4] shrink-0">
            {approval.selectedOption || 'Отменено'}
          </span>
          {approval.userComment && (
            <span className="truncate">«{approval.userComment}»</span>
          )}
        </div>
        <span className="text-[11px] shrink-0">{approval.decidedBy === 'duet' ? 'Через Claude Duet' : approval.decidedBy === 'user' ? 'Владелец в ACC' : authorMeta.label}</span>
      </div>
    );
  }

  return (
    <div className="rounded-2xl border border-[#D97757]/50 bg-white dark:bg-[#2E2D2A] p-4 shadow-[0_2px_12px_rgba(217,119,87,0.08)] space-y-3">
      <div className="space-y-0.5">
        <div className="text-[11px] font-medium uppercase tracking-wider text-[#B85C3D] dark:text-[#E28F72]">
          {authorMeta.label} ждёт решения
        </div>
        <h4 className="font-editorial text-[16px] font-semibold text-[#141413] dark:text-[#ECEBE4]">
          {approval.title}
        </h4>
      </div>

      <p className="max-h-72 overflow-auto break-words text-[13.5px] text-[#3D3D3A] dark:text-[#D2D1C9] whitespace-pre-wrap leading-relaxed bg-[#FAF9F5] dark:bg-[#242321] border border-[#E6E4DC] dark:border-[#383733] rounded-xl p-3">
        {approval.description}
      </p>

      <input
        type="text"
        value={comment}
        onChange={(e) => setComment(e.target.value)}
        placeholder="Необязательный комментарий..."
        className="w-full px-3 py-2 rounded-xl bg-[#FAF9F5] dark:bg-[#242321] border border-[#E5E4DC] dark:border-[#3A3935] text-xs text-[#141413] dark:text-[#ECEBE4] placeholder:text-[#9B9A93] focus:outline-none focus:border-[#D97757]"
      />

      <div className="flex items-center gap-2 flex-wrap">
        {approval.options.map((opt, idx) => {
          const isNegative =
            /reject|cancel|deny|отклон|отмен|нет/i.test(opt) ||
            (approval.options.length === 2 && idx === 1);
          return (
            <button
              key={opt}
              disabled={submitting}
              onClick={() => handleChoose(opt)}
              className={`px-4 py-1.5 rounded-xl text-xs font-medium transition cursor-pointer disabled:opacity-50 ${
                idx === 0 && !isNegative
                  ? 'bg-[#D97757] hover:bg-[#C66547] text-white'
                  : 'bg-[#F0EEE6] hover:bg-[#E5E2D7] dark:bg-[#3A3935] dark:hover:bg-[#464540] text-[#141413] dark:text-[#ECEBE4]'
              }`}
            >
              {opt}
            </button>
          );
        })}
      </div>
    </div>
  );
});
