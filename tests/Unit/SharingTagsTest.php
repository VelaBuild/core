<?php

namespace VelaBuild\Core\Tests\Unit;

use Illuminate\Support\Facades\Blade;
use VelaBuild\Core\Tests\PackageTestCase;

/** A page that set no sharing tags of its own was shared as the site's name with no text. */
class SharingTagsTest extends PackageTestCase
{
    private function headOf(string $sections): string
    {
        return Blade::render($sections . "@include('vela::templates._partials.meta-opengraph')");
    }

    public function test_a_shared_link_shows_the_pages_title_and_description(): void
    {
        $html = $this->headOf("@section('title', 'Work & Dinners')@section('description', 'Say \"hi\"')");

        $this->assertStringContainsString('property="og:title" content="Work &amp; Dinners"', $html);
        $this->assertStringContainsString('name="twitter:title" content="Work &amp; Dinners"', $html);
        $this->assertStringContainsString('property="og:description" content="Say &quot;hi&quot;"', $html);
        $this->assertStringContainsString('name="twitter:description" content="Say &quot;hi&quot;"', $html);
    }

    public function test_the_pages_own_sharing_tags_win_and_a_bare_page_shows_the_site_name(): void
    {
        $html = $this->headOf("@section('title', 'Page')@section('og_title', 'Shared')@section('twitter_title', 'Tweeted')");
        $this->assertStringContainsString('property="og:title" content="Shared"', $html);
        $this->assertStringContainsString('name="twitter:title" content="Tweeted"', $html);

        $this->assertStringContainsString('property="og:title" content="' . e(config('app.name', 'Vela CMS')) . '"', $this->headOf(''));

        // The same standing description as the page's own description tag (meta-seo).
        config(['vela.site.description' => 'A café & garage']);
        $this->assertStringContainsString('property="og:description" content="A café &amp; garage"', $this->headOf(''));
    }
}
