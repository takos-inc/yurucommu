import { createSignal, Show } from "solid-js";

interface UserAvatarProps {
  avatarUrl: string | null;
  name: string;
  size?: number | "small" | "medium" | "large";
  class?: string;
  /** The name is already shown next to the avatar: hide it from screen
   * readers so the surrounding control is not named twice. */
  decorative?: boolean;
}

export function UserAvatar(props: UserAvatarProps) {
  const namedSizes: Record<string, number> = {
    small: 32,
    medium: 36,
    large: 40,
  };

  const pixelSize = () => {
    const s = props.size ?? "medium";
    return typeof s === "number" ? s : namedSizes[s];
  };
  const fontSize = () => {
    const px = pixelSize();
    return px < 32
      ? "text-xs"
      : px < 40
        ? "text-sm"
        : px < 56
          ? "text-base"
          : "text-xl";
  };

  const initial = () => (
    <span
      class={`text-neutral-300 ${fontSize()}`}
      aria-hidden={props.decorative ? "true" : undefined}
      role={props.decorative ? undefined : "img"}
      aria-label={props.decorative ? undefined : props.name}
    >
      {Array.from(props.name.trim())[0]?.toUpperCase()}
    </span>
  );

  return (
    <div
      class={`rounded-full bg-neutral-700 flex items-center justify-center shrink-0 overflow-hidden ${
        props.class ?? ""
      }`}
      style={{ width: `${pixelSize()}px`, height: `${pixelSize()}px` }}
    >
      <Show keyed when={props.avatarUrl} fallback={initial()}>
        {(url) => {
          // Each URL owns its error state, including after an avatar change.
          const [failed, setFailed] = createSignal(false);
          return (
            <Show when={!failed()} fallback={initial()}>
              <img
                src={url}
                alt={props.decorative ? "" : props.name}
                loading="lazy"
                decoding="async"
                class="w-full h-full object-cover"
                onError={() => setFailed(true)}
              />
            </Show>
          );
        }}
      </Show>
    </div>
  );
}
