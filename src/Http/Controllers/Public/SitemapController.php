<?php

namespace VelaBuild\Core\Http\Controllers\Public;

use Illuminate\Support\Facades\Cache;
use Illuminate\Support\Facades\Log;
use Illuminate\Support\Str;
use Mcamara\LaravelLocalization\Facades\LaravelLocalization;
use VelaBuild\Core\Http\Controllers\Controller;
use VelaBuild\Core\Models\Category;
use VelaBuild\Core\Models\Content;
use VelaBuild\Core\Models\Page;
use VelaBuild\Core\Models\VelaConfig;
use VelaBuild\Core\Services\PublicRoutes;

/**
 * /sitemap.xml — every public URL of the site: home, published pages,
 * published posts, the post and category listings, each category. On a
 * multilingual site each URL carries xhtml:link alternates for every
 * active language, matching the hreflang tags in the page <head>.
 *
 * robots.txt has always pointed here; this is what answers.
 *
 * Unlisted pages stay out (that is what unlisted means), and a restricted
 * site with noindex gets an empty urlset rather than a list of URLs it has
 * asked search engines not to index. Cached for an hour; content saves
 * flush it via {@see self::forget()}. Plugins add their own pages with
 * {@see self::source()}.
 */
class SitemapController extends Controller
{
    public const CACHE_KEY = 'vela:sitemap.xml';

    /** @var array<string, callable(): iterable<string, \DateTimeInterface|null>> */
    private static array $sources = [];

    private const HREFLANG_MAP = ['dk' => 'da'];

    public function show()
    {
        try {
            $xml = Cache::remember(self::CACHE_KEY, 3600, fn () => $this->generate());
        } catch (\Throwable $e) {
            // DB down: an empty, valid sitemap beats a 500 that Search Console
            // reports as a broken sitemap. Not cached, so the next hit retries.
            Log::warning('Vela: sitemap generation failed', ['error' => $e->getMessage()]);
            $xml = $this->wrap('');
        }

        return response($xml, 200)
            ->header('Content-Type', 'application/xml; charset=UTF-8')
            ->header('Cache-Control', 'public, max-age=3600');
    }

    public static function forget(): void
    {
        Cache::forget(self::CACHE_KEY);
    }

    /**
     * Pages a plugin serves on its own routes, listed after the CMS's own: the
     * callable gives path => last change. Call {@see self::forget()} when they change.
     */
    public static function source(string $name, callable $paths): void
    {
        self::$sources[$name] = $paths;
    }

    private function generate(): string
    {
        if ($this->hiddenFromSearch()) {
            return $this->wrap('');
        }

        $entries = [];
        $add = function (string $path, $lastmod = null) use (&$entries) {
            // Only what the CMS itself serves: a host app's route on the same
            // path (vela.build redirects /status) shadows the page.
            if (PublicRoutes::answers($path)) {
                $entries[$path] = $lastmod;
            }
        };

        $home = Page::where('slug', 'home')
            ->where('locale', config('vela.primary_language', 'en'))
            ->where('status', 'published')
            ->first();
        $add('/', $home?->updated_at);

        Page::where('locale', config('vela.primary_language', 'en'))
            ->where('status', 'published')
            ->where('slug', '!=', 'home')
            ->orderBy('order_column')
            ->get(['slug', 'updated_at'])
            ->each(fn ($p) => $add('/' . $p->slug, $p->updated_at));

        $posts = Content::where('status', 'published')
            ->where(fn ($q) => $q->whereNull('published_at')->orWhere('published_at', '<=', now()))
            ->orderByRaw('COALESCE(published_at, created_at) DESC')
            ->get(['slug', 'updated_at', 'published_at']);

        if ($posts->isNotEmpty()) {
            $add('/posts', $posts->max('updated_at'));
            $posts->each(fn ($p) => $add('/posts/' . $p->slug, $p->updated_at));

            $categories = Category::orderBy('order_by')->get(['name', 'updated_at']);
            if ($categories->isNotEmpty()) {
                $add('/categories', $categories->max('updated_at'));
                $categories->each(fn ($c) => $add('/categories/' . Str::slug($c->name), $c->updated_at));
            }
        }

        $locales = array_keys(LaravelLocalization::getSupportedLocales());
        $body = '';
        foreach ($entries as $path => $lastmod) {
            $loc = $path === '/' ? rtrim(url('/'), '/') . '/' : url($path);
            $body .= $this->urlEntry($loc, $lastmod, $locales);
        }

        foreach (self::$sources as $name => $paths) {
            try {
                foreach ($paths() as $path => $lastmod) {
                    $path = '/' . ltrim((string) $path, '/');
                    if (!array_key_exists($path, $entries)) {
                        $entries[$path] = $lastmod;
                        // Not on the CMS's localised routes, so no alternates are claimed.
                        $body .= $this->urlEntry(url($path), $lastmod, []);
                    }
                }
            } catch (\Throwable $e) {
                // One plugin's fault never costs the site the rest of its sitemap.
                Log::warning('Vela: a plugin could not list its pages in the sitemap', ['source' => $name, 'error' => $e->getMessage()]);
            }
        }

        return $this->wrap($body);
    }

    private function urlEntry(string $loc, $lastmod, array $locales): string
    {
        $out = "  <url>\n    <loc>" . e($loc) . "</loc>\n";
        if ($lastmod) {
            $out .= '    <lastmod>' . $lastmod->format(DATE_ATOM) . "</lastmod>\n";
        }
        if (count($locales) > 1) {
            foreach ($locales as $code) {
                // Same call as the hreflang tags in the page <head>, so the two agree.
                $href = LaravelLocalization::getLocalizedURL($code, $loc);
                $lang = self::HREFLANG_MAP[$code] ?? $code;
                $out .= '    <xhtml:link rel="alternate" hreflang="' . e($lang) . '" href="' . e($href) . "\"/>\n";
            }
        }

        return $out . "  </url>\n";
    }

    private function wrap(string $body): string
    {
        return '<?xml version="1.0" encoding="UTF-8"?>' . "\n"
            . '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"'
            . ' xmlns:xhtml="http://www.w3.org/1999/xhtml">' . "\n"
            . $body
            . "</urlset>\n";
    }

    private function hiddenFromSearch(): bool
    {
        $settings = VelaConfig::whereIn('key', ['visibility_mode', 'visibility_noindex'])
            ->pluck('value', 'key')->toArray();
        $mode = $settings['visibility_mode'] ?? config('vela.visibility.mode', 'public');
        $noindex = ($settings['visibility_noindex'] ?? '0') === '1' || config('vela.visibility.noindex', false);

        return $mode === 'restricted' && $noindex;
    }
}
