<?php

namespace VelaBuild\Core\Tests\Feature;

use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Schema;
use VelaBuild\Core\Mcp\VelaMcpGateway;
use VelaBuild\Core\Models\FormSubmission;
use VelaBuild\Core\Models\Page;
use VelaBuild\Core\Support\CompletedActions;
use VelaBuild\Core\Tests\PackageTestCase;

/** A connected service reads how many forms and orders were completed, as numbers only. */
class CompletedActionsTest extends PackageTestCase
{
    private function actions(): array
    {
        return app(VelaMcpGateway::class)->call('site.describe', [])['actions'];
    }

    private function day(int $ago): string
    {
        return now('UTC')->subDays($ago)->toDateString();
    }

    public function test_a_site_without_forms_or_a_shop_counts_nothing(): void
    {
        $this->assertSame(['on' => false, 'since' => null, 'tools' => [], 'kinds' => [], 'days' => []], $this->actions());
    }

    public function test_completed_forms_are_counted_by_day(): void
    {
        $page = Page::factory()->create();
        foreach ([200, 5, 5, 2] as $ago) {
            FormSubmission::create(['page_id' => $page->id, 'data' => ['name' => 'Private Person']])->forceFill(['created_at' => now('UTC')->subDays($ago)->setTime(12, 0)])->save();
        }

        $actions = $this->actions();

        $this->assertSame(['enquiry' => $this->day(200)], $actions['kinds']);
        $this->assertSame([[$this->day(5), 2], [$this->day(2), 1]], array_map(fn ($day) => [$day['date'], $day['count']], $actions['days']));
        $this->assertStringNotContainsString('Private', json_encode($actions));
    }

    public function test_only_paid_orders_that_were_kept_are_counted(): void
    {
        Schema::create('vela_store_products', fn (Blueprint $table) => $table->timestamps());
        Schema::create('vela_store_orders', function (Blueprint $table) {
            $table->string('status');
            $table->timestamp('paid_at')->nullable();
            $table->timestamps();
            $table->softDeletes();
        });
        $row = fn (string $status, ?string $paid, ?string $deleted = null) => ['status' => $status, 'paid_at' => $paid, 'created_at' => now('UTC')->subDays(9), 'deleted_at' => $deleted];
        $noon = $this->day(3) . ' 12:00:00';
        DB::table('vela_store_orders')->insert([$row('paid', $noon), $row('fulfilled', $noon), $row('refunded', $noon), $row('pending', null), $row('paid', $noon, $noon)]);

        $this->assertSame([['date' => $this->day(3), 'kind' => 'order', 'source' => 'store', 'count' => 2]], $this->actions()['days']);
    }

    public function test_a_site_adds_its_own_and_one_that_fails_leaves_the_rest(): void
    {
        $counts = app(CompletedActions::class);
        $counts->register('signup', 'waitlist', $this->day(6), fn ($from) => [$this->day(4) . ' 12:00:00', $this->day(8) . ' 12:00:00']);
        $counts->register('order', 'broken', $this->day(6), fn ($from) => throw new \RuntimeException('no such table'));

        $actions = $this->actions();

        $this->assertSame(['signup' => $this->day(6)], $actions['kinds']);
        $this->assertSame([1], array_column($actions['days'], 'count'));
        $this->expectException(\InvalidArgumentException::class);
        $counts->register('visit', 'home', $this->day(6), fn ($from) => []);
    }
}
