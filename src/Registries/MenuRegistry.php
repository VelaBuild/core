<?php

namespace VelaBuild\Core\Registries;

use Illuminate\Support\Str;

class MenuRegistry
{
    protected array $items = [];

    public function register(string $name, array $config): void
    {
        $this->items[$name] = array_merge([
            'label' => $name,
            'icon' => 'fa-circle',
            'route' => '#',
            'gate' => null,
            'group' => 'general',
            'order' => 999,
            'children' => [],
        ], $config);
    }

    public function get(string $name): ?array
    {
        return $this->items[$name] ?? null;
    }

    public function all(): array
    {
        return $this->items;
    }

    public function grouped(): array
    {
        $grouped = [];
        foreach ($this->items as $name => $item) {
            $grouped[$item['group']][$name] = $item;
        }
        foreach ($grouped as &$group) {
            uasort($group, fn ($a, $b) => ($a['order'] ?? 999) <=> ($b['order'] ?? 999));
        }
        return $grouped;
    }

    /**
     * Label of the menu item the given route belongs to, for the breadcrumb.
     */
    public function activeLabel(?string $routeName): ?string
    {
        return $this->activeEntry($routeName)['label'] ?? null;
    }

    /**
     * Route of the menu item the given route belongs to: the sidebar marks the
     * item (or child) registered with this route as the current one.
     */
    public function activeRoute(?string $routeName): ?string
    {
        return $this->activeEntry($routeName)['route'] ?? null;
    }

    /**
     * The menu item (or child) the given route belongs to.
     *
     * An item registered as "vela.admin.pages.index" covers every
     * "vela.admin.pages.*" route, so the edit and create screens belong to it
     * too. An item can claim more routes with `active`: one pattern or a list
     * (`*` wildcards), e.g. 'hosting.staff.*' for a section with several
     * screens. When several items match, the most specific one wins.
     */
    public function activeEntry(?string $routeName): ?array
    {
        if ($routeName === null) {
            return null;
        }

        $best = null;
        $bestLength = -1;

        $consider = function (array $entry) use ($routeName, &$best, &$bestLength) {
            $length = $this->matchLength($entry, $routeName);
            if ($length > $bestLength) {
                $best = $entry;
                $bestLength = $length;
            }
        };

        foreach ($this->items as $item) {
            $consider($item);
            foreach ($item['children'] ?? [] as $child) {
                $consider($child);
            }
        }

        return $best;
    }

    /** How specifically the entry matches the route: -1 for not at all. */
    private function matchLength(array $entry, string $routeName): int
    {
        $route = (string) ($entry['route'] ?? '');
        if ($route === '' || str_starts_with($route, '#') || str_starts_with($route, 'http')) {
            return -1;
        }

        $length = -1;
        $family = preg_replace('/\.index$/', '', $route);
        if ($routeName === $route || str_starts_with($routeName, $family . '.')) {
            $length = strlen($route);
        }
        foreach ((array) ($entry['active'] ?? []) as $pattern) {
            if (is_string($pattern) && $pattern !== '' && Str::is($pattern, $routeName)) {
                $length = max($length, strlen(rtrim($pattern, '.*')));
            }
        }

        return $length;
    }
}
