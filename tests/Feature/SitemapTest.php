<?php

namespace VelaBuild\Core\Tests\Feature;

use Illuminate\Foundation\Testing\DatabaseTransactions;
use VelaBuild\Core\Http\Controllers\Public\SitemapController;
use VelaBuild\Core\Models\Category;
use VelaBuild\Core\Models\Content;
use VelaBuild\Core\Models\Page;
use VelaBuild\Core\Models\VelaConfig;
use VelaBuild\Core\Services\PublicRoutes;
use VelaBuild\Core\Tests\PackageTestCase;

/**
 * robots.txt has always said "Sitemap: /sitemap.xml" and nothing answered
 * it: every Vela site pointed search engines at a 404.
 */
class SitemapTest extends PackageTestCase
{
    use DatabaseTransactions;

    private string $staticDir;

    protected function setUp(): void
    {
        parent::setUp();
        SitemapController::forget();
        PublicRoutes::flush();
        // Saving a page or post writes static files, and every /posts request
        // imports from them: a shared directory leaks content between tests.
        $this->staticDir = sys_get_temp_dir() . '/vela-sitemap-test-' . bin2hex(random_bytes(4));
        mkdir($this->staticDir);
        config(['vela.static.path' => $this->staticDir]);
    }

    protected function tearDown(): void
    {
        (new \Illuminate\Filesystem\Filesystem())->deleteDirectory($this->staticDir);
        parent::tearDown();
    }

    /** A host app's route, registered ahead of the CMS catch-all as it is in a real app. */
    private function hostRoute(\Illuminate\Routing\Route $route): void
    {
        $routes = app('router')->getRoutes();
        $ordered = new \Illuminate\Routing\RouteCollection();
        $ordered->add($route);
        foreach ($routes->getRoutes() as $r) {
            if ($r !== $route) {
                $ordered->add($r);
            }
        }
        app('router')->setRoutes($ordered);
        PublicRoutes::flush();
    }

    public function test_a_plugin_lists_its_own_pages_and_a_broken_one_costs_nothing(): void
    {
        Page::create(['title' => 'Pricing', 'slug' => 'pricing', 'locale' => 'en', 'status' => 'published']);
        SitemapController::source('broken', fn () => throw new \RuntimeException('no table'));
        SitemapController::source('shop', fn () => ['shop' => null, '/shop/product/red-kettle' => now()->setDate(2026, 12, 1), '/pricing' => null]);

        $xml = $this->get('/sitemap.xml')->assertOk()->getContent();
        SitemapController::source('broken', fn () => []);
        SitemapController::source('shop', fn () => []);

        $this->assertStringContainsString('<loc>' . url('/shop') . '</loc>', $xml);
        $this->assertMatchesRegularExpression('#/shop/product/red-kettle</loc>\s*<lastmod>2026-12-01T#', $xml);
        $this->assertSame(1, substr_count($xml, '<loc>' . url('/pricing') . '</loc>'));
    }

    public function test_lists_home_published_pages_posts_and_categories(): void
    {
        Page::create(['title' => 'Home', 'slug' => 'home', 'locale' => 'en', 'status' => 'published']);
        Page::create(['title' => 'Pricing', 'slug' => 'pricing', 'locale' => 'en', 'status' => 'published']);
        Page::create(['title' => 'Draft', 'slug' => 'draft-page', 'locale' => 'en', 'status' => 'draft']);
        Page::create(['title' => 'Secret', 'slug' => 'secret', 'locale' => 'en', 'status' => 'unlisted']);
        Content::create(['title' => 'Hello world', 'slug' => 'hello-world', 'status' => 'published']);
        Content::create(['title' => 'Not yet', 'slug' => 'not-yet', 'status' => 'draft']);
        Content::create(['title' => 'Later', 'slug' => 'later', 'status' => 'published', 'published_at' => now()->addWeek()]);
        Category::create(['name' => 'Release Notes']);

        $res = $this->get('/sitemap.xml');

        $res->assertOk();
        $this->assertStringContainsString('application/xml', $res->headers->get('Content-Type'));
        $xml = $res->getContent();
        $this->assertNotFalse(simplexml_load_string($xml), 'sitemap is not well-formed XML');

        foreach (['/</loc>', '/pricing</loc>', '/posts</loc>', '/posts/hello-world</loc>',
                  '/categories</loc>', '/categories/release-notes</loc>'] as $loc) {
            $this->assertStringContainsString($loc, $xml);
        }
        foreach (['draft-page', 'secret', 'not-yet', '/posts/later', '/home</loc>'] as $absent) {
            $this->assertStringNotContainsString($absent, $xml);
        }
    }

    public function test_a_new_page_appears_without_waiting_for_the_cache(): void
    {
        $this->get('/sitemap.xml')->assertOk();

        Page::create(['title' => 'Docs', 'slug' => 'docs', 'locale' => 'en', 'status' => 'published']);

        $this->assertStringContainsString('/docs</loc>', $this->get('/sitemap.xml')->getContent());
    }

    public function test_a_page_shadowed_by_a_host_app_route_is_left_out(): void
    {
        // vela.build redirects /status to status.vela.build; the CMS page of
        // the same name can never be reached, so it must not be listed.
        $this->hostRoute(\Illuminate\Support\Facades\Route::redirect('/status', 'https://status.example', 301));
        Page::create(['title' => 'Status', 'slug' => 'status', 'locale' => 'en', 'status' => 'published']);
        Page::create(['title' => 'Pricing', 'slug' => 'pricing', 'locale' => 'en', 'status' => 'published']);

        $xml = $this->get('/sitemap.xml')->getContent();

        $this->assertStringNotContainsString('/status</loc>', $xml);
        $this->assertStringContainsString('/pricing</loc>', $xml);
    }

    public function test_empty_listings_are_noindex_and_full_ones_are_not(): void
    {
        $this->assertStringContainsString('content="noindex, follow"', $this->get('/posts')->getContent());

        Content::create(['title' => 'Hello world', 'slug' => 'hello-world', 'status' => 'published', 'type' => 'post']);

        $html = $this->get('/posts')->getContent();
        $this->assertStringNotContainsString('noindex', $html);
        $this->assertStringContainsString('content="index, follow"', $html);
    }

    public function test_restricted_noindex_site_lists_nothing(): void
    {
        Page::create(['title' => 'Pricing', 'slug' => 'pricing', 'locale' => 'en', 'status' => 'published']);
        VelaConfig::updateOrCreate(['key' => 'visibility_mode'], ['value' => 'restricted']);
        VelaConfig::updateOrCreate(['key' => 'visibility_noindex'], ['value' => '1']);

        $xml = $this->get('/sitemap.xml')->assertOk()->getContent();

        $this->assertStringNotContainsString('<url>', $xml);
    }
}
