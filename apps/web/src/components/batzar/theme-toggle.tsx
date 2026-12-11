import { MonitorIcon, MoonIcon, SunIcon } from "lucide-react";
import { useState } from "react";
import { chooseTheme, storedChoice } from "../../theme.ts";
import type { ThemeChoice } from "../../theme.ts";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

const choices: ReadonlyArray<{ value: ThemeChoice; label: string; Icon: typeof SunIcon }> = [
  { value: "light", label: "Light", Icon: SunIcon },
  { value: "dark", label: "Dark", Icon: MoonIcon },
  { value: "system", label: "System", Icon: MonitorIcon },
];

/**
 * The theme menu of the Owner pages: light, dark, or as the system prefers. The button's icon
 * follows the theme on the page through CSS, so it is right before the island hydrates.
 */
export function ThemeToggle() {
  // Read when the menu opens, so that the server and the first render in the browser agree.
  const [choice, setChoice] = useState<ThemeChoice>("system");
  return (
    <DropdownMenu onOpenChange={(open) => open && setChoice(storedChoice())}>
      <DropdownMenuTrigger render={<Button variant="ghost" size="icon-sm" aria-label="Theme" />}>
        <SunIcon className="dark:hidden" />
        <MoonIcon className="hidden dark:block" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-36">
        <DropdownMenuGroup>
          <DropdownMenuLabel>Theme</DropdownMenuLabel>
          <DropdownMenuRadioGroup
            value={choice}
            onValueChange={(value: ThemeChoice) => {
              setChoice(value);
              chooseTheme(value);
            }}
          >
            {choices.map(({ value, label, Icon }) => (
              <DropdownMenuRadioItem key={value} value={value}>
                <Icon />
                {label}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
