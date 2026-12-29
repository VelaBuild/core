<?php

namespace VelaBuild\Core\Services;

use Illuminate\Http\Request;
use Illuminate\Support\Facades\Route;

/**
 * Whether a path is one of the CMS's own public pages (home, a page, posts,
 * categories) or belongs to something else the host app registered.
 *
 * Core used to assume every path was its own. A host app's routes broke
 * that twice: links to /app/register on a translated page became
 * /th/app/register (a 404 in every language), and a published page called
 * "status" went into the sitemap although the app redirects /status
 * elsewhere. The router already knows which route answers a path; ask it.
 */
class PublicRoutes
{
    /** @var array<string, bool> */
    private static array $cache = [];

    /**
     * @param string      $path   without a language prefix: '/', '/about', '/app/register'
     * @param string|null $locale the language being rendered. The public routes are
     *                            registered under the current request's language
     *                            prefix (th/{slug} while serving /th/...), so the
     *                            prefixed form is tried too.
     */
    public static function answers(string $path, ?string $locale = null): bool
    {
        $path = '/' . ltrim((string) parse_url($path, PHP_URL_PATH), '/');
        $key = $locale . '|' . $path;

        if (!array_key_exists($key, self::$cache)) {
            $candidates = [$path];
            if ($locale !== null && $locale !== '') {
                $candidates[] = '/' . $locale . ($path === '/' ? '' : $path);
            }
            self::$cache[$key] = false;
            foreach ($candidates as $candidate) {
                if (self::isPublicRoute($candidate)) {
                    self::$cache[$key] = true;
                    break;
                }
            }
        }

        return self::$cache[$key];
    }

    /**
     * Whether a route of the host app or a package (the store's /shop) answers this path, so that a
     * CMS page with the same address is never what a visitor gets there. False when nothing answers it.
     */
    public static function takenByHost(string $path): bool
    {
        try {
            $route = Route::getRoutes()->match(Request::create('/' . ltrim($path, '/'), 'GET'));
        } catch (\Throwable $e) {
            return false;
        }

        return !$route->isFallback && !str_starts_with((string) $route->getName(), 'vela.public.');
    }

    private static function isPublicRoute(string $path): bool
    {
        try {
            $name = (string) Route::getRoutes()->match(Request::create($path, 'GET'))->getName();
        } catch (\Throwable $e) {
            return false;   // no route (404) or wrong method: not ours
        }

        return str_starts_with($name, 'vela.public.') && $name !== 'vela.public.page-form.submit';
    }

    public static function flush(): void
    {
        self::$cache = [];
    }
}
