import { useEffect, useId, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { QUALITY_OPTIONS } from "./quality";
import type { Quality } from "./quality";

type QualitySelectProps = {
  value: Quality;
  onChange: (value: Quality) => void;
  disabled?: boolean;
  // Texto curto exibido ao lado do valor (ex.: degrau atual da qualidade automática).
  detail?: string;
};

// Seletor de qualidade com visual próprio (o <select> nativo não permite
// estilizar a lista de opções). Segue o padrão ARIA de "listbox" com teclado.
export default function QualitySelect({ value, onChange, disabled, detail }: QualitySelectProps) {
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const listRef = useRef<HTMLUListElement | null>(null);
  const labelId = useId();
  const listId = useId();

  const selectedIndex = Math.max(
    0,
    QUALITY_OPTIONS.findIndex((option) => option.value === value)
  );
  const selected = QUALITY_OPTIONS[selectedIndex];

  useEffect(() => {
    if (!open) return;

    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };

    document.addEventListener("pointerdown", onPointerDown);
    listRef.current?.focus();
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [open]);

  function openList() {
    if (disabled) return;
    setActiveIndex(selectedIndex);
    setOpen(true);
  }

  function choose(index: number) {
    onChange(QUALITY_OPTIONS[index].value);
    setOpen(false);
    buttonRef.current?.focus();
  }

  function onButtonKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      openList();
    }
  }

  function onListKeyDown(event: KeyboardEvent<HTMLUListElement>) {
    const last = QUALITY_OPTIONS.length - 1;

    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        setActiveIndex((index) => Math.min(index + 1, last));
        break;
      case "ArrowUp":
        event.preventDefault();
        setActiveIndex((index) => Math.max(index - 1, 0));
        break;
      case "Home":
        event.preventDefault();
        setActiveIndex(0);
        break;
      case "End":
        event.preventDefault();
        setActiveIndex(last);
        break;
      case "Enter":
      case " ":
        event.preventDefault();
        choose(activeIndex);
        break;
      case "Escape":
        event.preventDefault();
        setOpen(false);
        buttonRef.current?.focus();
        break;
      case "Tab":
        setOpen(false);
        break;
    }
  }

  return (
    <div
      className={`quality-select${open ? " is-open" : ""}${disabled ? " is-disabled" : ""}`}
      ref={rootRef}
    >
      <span className="quality-select__label" id={labelId}>
        Qualidade
      </span>

      <button
        type="button"
        className="quality-select__trigger"
        ref={buttonRef}
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listId}
        aria-labelledby={`${labelId} ${listId}-value`}
        title="Qualidade da transmissão"
        onClick={() => (open ? setOpen(false) : openList())}
        onKeyDown={onButtonKeyDown}
      >
        {selected.value === "auto" && (
          <svg className="quality-select__auto" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M13 3 5 14h6l-1 7 8-11h-6l1-7Z" />
          </svg>
        )}
        <span className="quality-select__value" id={`${listId}-value`}>
          {selected.label}
        </span>
        {detail && <span className="quality-select__detail">{detail}</span>}
        <svg className="quality-select__chevron" viewBox="0 0 24 24" aria-hidden="true">
          <path d="m6 9 6 6 6-6" />
        </svg>
      </button>

      {open && (
        <ul
          className="quality-select__list"
          id={listId}
          role="listbox"
          tabIndex={-1}
          ref={listRef}
          aria-labelledby={labelId}
          aria-activedescendant={`${listId}-${activeIndex}`}
          onKeyDown={onListKeyDown}
        >
          {QUALITY_OPTIONS.map((option, index) => (
            <li
              key={option.value}
              id={`${listId}-${index}`}
              role="option"
              aria-selected={option.value === value}
              className={`quality-select__option${index === activeIndex ? " is-active" : ""}`}
              onPointerEnter={() => setActiveIndex(index)}
              onClick={() => choose(index)}
            >
              <span className="quality-select__option-text">
                <strong>{option.label}</strong>
                <small>{option.hint}</small>
              </span>
              {option.value === value && (
                <svg className="quality-select__check" viewBox="0 0 24 24" aria-hidden="true">
                  <path d="m5 12 4.5 4.5L19 7" />
                </svg>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
