import { Check } from "lucide-react";

export interface SelectableBadgeOption<Value extends string = string> {
  value: Value;
  label: string;
  tone?: string;
  count?: number;
}

export function SelectableBadges<Value extends string>({
  label,
  options,
  value,
  onChange,
  className = "",
}: {
  label: string;
  options: readonly SelectableBadgeOption<Value>[];
  value: Value;
  onChange: (value: Value) => void;
  className?: string;
}) {
  return (
    <div className={`selectable-badges ${className}`.trim()} role="group" aria-label={label}>
      {options.map((option) => {
        const selected = value === option.value;
        return (
          <button
            key={option.value}
            type="button"
            className="selectable-badge"
            data-tone={option.tone}
            aria-pressed={selected}
            onClick={() => {
              onChange(option.value);
            }}
          >
            <span className="selectable-badge-check" aria-hidden="true">
              {selected && <Check size={14} />}
            </span>
            <span className="selectable-badge-label">{option.label}</span>
            {option.count !== undefined && option.count > 0 && (
              <span className="selectable-badge-count">{option.count}</span>
            )}
          </button>
        );
      })}
    </div>
  );
}
