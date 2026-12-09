<?php

namespace VelaBuild\Core\Tests\Feature;

use Illuminate\Foundation\Testing\DatabaseTransactions;
use VelaBuild\Core\Http\Controllers\Public\SitemapController;
use VelaBuild\Core\Models\Category;
use VelaBuild\Core\Models\Content;
use VelaBuild\Core\Models\Page;
use VelaBuild\Core\Models\VelaConfig;
use VelaBuild\Core\Tests\PackageTestCase;

/**
 * robots.txt has always said "Sitemap: /sitemap.xml" and nothing answered
 * it: every Vela site pointed search engines at a 404.
 */
class SitemapTest extends PackageTestCase
{
    use DatabaseTransactions;

    protected function setUp(): void
    {
        parent::setUp();
        SitemapController::forget();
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

    public function test_restricted_noindex_site_lists_nothing(): void
    {
        Page::create(['title' => 'Pricing', 'slug' => 'pricing', 'locale' => 'en', 'status' => 'published']);
        VelaConfig::updateOrCreate(['key' => 'visibility_mode'], ['value' => 'restricted']);
        VelaConfig::updateOrCreate(['key' => 'visibility_noindex'], ['value' => '1']);

        $xml = $this->get('/sitemap.xml')->assertOk()->getContent();

        $this->assertStringNotContainsString('<url>', $xml);
    }
}
