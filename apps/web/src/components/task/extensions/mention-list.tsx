import { forwardRef, useEffect, useImperativeHandle, useState } from "react";
import { useTranslation } from "react-i18next";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { getInitials } from "@/lib/get-initials";

export type MentionMember = {
  id: string;
  label: string;
  image?: string | null;
  // SPEC-2026-12-06 T5: agent-session candidates render in their own
  // labeled group with host + online/offline, distinct from People.
  kind?: "user" | "agent_session";
  sessionId?: string;
  host?: string;
  online?: boolean;
};

export type MentionListRef = {
  onKeyDown: (props: { event: KeyboardEvent }) => boolean;
};

type MentionListProps = {
  items: MentionMember[];
  command: (item: MentionMember) => void;
};

const MentionList = forwardRef<MentionListRef, MentionListProps>(
  ({ items, command }, ref) => {
    const { t } = useTranslation("activity");
    const [selected, setSelected] = useState(0);

    // biome-ignore lint/correctness/useExhaustiveDependencies: reset on items change
    useEffect(() => setSelected(0), [items]);

    const select = (index: number) => {
      const item = items[index];
      if (item) command(item);
    };

    useImperativeHandle(ref, () => ({
      onKeyDown: ({ event }) => {
        if (items.length === 0) return false;
        if (event.key === "ArrowUp") {
          setSelected((s) => (s + items.length - 1) % items.length);
          return true;
        }
        if (event.key === "ArrowDown") {
          setSelected((s) => (s + 1) % items.length);
          return true;
        }
        if (event.key === "Enter") {
          select(selected);
          return true;
        }
        return false;
      },
    }));

    if (items.length === 0) return null;

    const peopleItems = items
      .map((item, index) => ({ item, index }))
      .filter(({ item }) => item.kind !== "agent_session");
    const agentItems = items
      .map((item, index) => ({ item, index }))
      .filter(({ item }) => item.kind === "agent_session");
    const hasGroups = agentItems.length > 0;

    const renderItem = ({ item, index }: { item: MentionMember; index: number }) => {
      const isAgent = item.kind === "agent_session";
      const accessibleLabel = isAgent
        ? `${item.label} · ${item.host ?? ""} · ${
            item.online
              ? t("sessionMention.online")
              : t("sessionMention.offline")
          }`
        : item.label;
      return (
        <button
          type="button"
          key={`${item.kind ?? "user"}:${item.id}`}
          id={`kaneo-mention-option-${index}`}
          role="option"
          aria-selected={index === selected}
          aria-label={accessibleLabel}
          className={`kaneo-mention-item flex min-h-11 w-full items-center gap-2 px-2 py-1.5 text-left${index === selected ? " is-active" : ""}`}
          onClick={() => select(index)}
          onMouseEnter={() => setSelected(index)}
        >
          <Avatar className="h-5 w-5 shrink-0">
            <AvatarImage src={item.image ?? ""} alt={item.label} />
            <AvatarFallback className="text-[9px] font-medium">
              {getInitials(item.label)}
            </AvatarFallback>
          </Avatar>
          <span className="min-w-0 flex-1 truncate">{item.label}</span>
          {isAgent ? (
            <span className="shrink-0 text-[11px] text-muted-foreground">
              {item.online
                ? t("sessionMention.online")
                : t("sessionMention.offline")}
            </span>
          ) : null}
        </button>
      );
    };

    return (
      <div
        className="kaneo-mention-list max-h-[min(50vh,320px)] overflow-y-auto"
        role="listbox"
        aria-label={t("sessionMention.listLabel")}
        aria-activedescendant={`kaneo-mention-option-${selected}`}
      >
        {hasGroups ? (
          <>
            {peopleItems.length > 0 ? (
              <div role="group" aria-label={t("sessionMention.people")}>
                <div className="px-2 pt-1.5 pb-0.5 text-[11px] font-medium text-muted-foreground">
                  {t("sessionMention.people")}
                </div>
                {peopleItems.map(renderItem)}
              </div>
            ) : null}
            <div role="group" aria-label={t("sessionMention.agentSessions")}>
              <div className="px-2 pt-1.5 pb-0.5 text-[11px] font-medium text-muted-foreground">
                {t("sessionMention.agentSessions")}
              </div>
              {agentItems.map(renderItem)}
            </div>
          </>
        ) : (
          items.map((item, index) => renderItem({ item, index }))
        )}
      </div>
    );
  },
);

MentionList.displayName = "MentionList";

export default MentionList;
