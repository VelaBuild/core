<?php

namespace VelaBuild\Core\Tests\Feature;

use Illuminate\Foundation\Testing\DatabaseTransactions;
use VelaBuild\Core\Helpers\MetaTagsHelper;
use VelaBuild\Core\Models\Page;
use VelaBuild\Core\Tests\PackageTestCase;

/** Search engines and AI assistants read a company's name from the structured data of its homepage. */
class HomepageNamesCompanyTest extends PackageTestCase
{
    use DatabaseTransactions;

    private function types(string $slug, ?array $stored): array
    {
        return array_column(MetaTagsHelper::pageObjects((new Page)->forceFill(['slug' => $slug, 'structured_data' => $stored])), '@type');
    }

    public function test_the_homepage_names_the_company_beside_what_is_stored(): void
    {
        config(['app.name' => 'Reef </script> Co', 'app.url' => 'https://example.test']);

        $this->assertSame(['Organization', 'WebSite'], $this->types('home', null));
        $this->assertSame(['WebPage', 'Organization', 'WebSite'], $this->types('home', [['@type' => 'WebPage', 'name' => 'Home']]));
        $this->assertSame(['WebSite', 'Organization'], $this->types('home', [['@type' => 'WebSite', 'name' => 'Reef']]));

        $html = view('vela::templates._partials.page-schema', ['page' => new Page(['slug' => 'home'])])->render();
        $this->assertSame(1, substr_count($html, '</script>'));
        $this->assertStringContainsString('"@type":"Organization","name":"Reef', $html);
    }

    public function test_a_stored_business_other_pages_and_an_unnamed_site_are_left_alone(): void
    {
        config(['app.name' => 'Reef']);
        $shop = [['@type' => ['LocalBusiness', 'CafeOrCoffeeShop'], 'name' => 'Reef Café']];

        $this->assertSame($shop, MetaTagsHelper::pageObjects((new Page)->forceFill(['slug' => 'home', 'structured_data' => $shop])));
        $this->assertSame([], $this->types('about', null));

        config(['app.name' => 'Laravel']);
        $this->assertSame([], $this->types('home', null));
    }
}
