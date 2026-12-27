<?php

namespace VelaBuild\Core\Support;

use Carbon\CarbonImmutable;
use Closure;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Schema;

/**
 * How often visitors complete something on this site: a contact form, a paid order, or what
 * the site registers itself. A connected marketing service reads one number for each UTC day,
 * never who it was or what they wrote.
 *
 * A site adds its own in a service provider:
 *
 *     app(CompletedActions::class)->register('signup', 'waitlist', '2026-05-01',
 *         fn ($from) => WaitlistSignup::where('created_at', '>=', $from)->pluck('created_at'));
 */
final class CompletedActions
{
    private const KINDS = ['enquiry', 'order', 'signup'];

    private const DAYS = 90;

    /** @var array<string, array{kind: string, since: string, dates: Closure}> */
    private array $registered = [];

    /**
     * @param string  $since the first day all of them were recorded, as YYYY-MM-DD
     * @param Closure $dates receives the first moment asked for and returns when each was completed
     */
    public function register(string $kind, string $source, string $since, Closure $dates): void
    {
        if (! in_array($kind, self::KINDS, true) || preg_match('/^[a-z0-9-]{1,80}$/D', $source) !== 1 || preg_match('/^\d{4}-\d{2}-\d{2}$/D', $since) !== 1) {
            throw new \InvalidArgumentException('Name an enquiry, order or signup, a source in lower case, and the first day as YYYY-MM-DD.');
        }
        $this->registered[$kind . ' ' . $source] = ['kind' => $kind, 'since' => $since, 'dates' => $dates];
    }

    /** @return array{on: bool, since: ?string, tools: list<string>, kinds: array<string, string>, days: list<array{date: string, kind: string, source: string, count: int}>} */
    public function report(): array
    {
        $from = CarbonImmutable::now('UTC')->startOfDay()->subDays(self::DAYS);
        $kinds = $days = $tools = [];
        foreach ([...$this->builtIn(), ...$this->registered] as $name => $action) {
            $source = substr($name, strlen($action['kind']) + 1);
            $counts = [];
            try {
                foreach (($action['dates'])($from->setTimezone(config('app.timezone', 'UTC'))) as $moment) {
                    $day = CarbonImmutable::parse($moment)->utc()->toDateString();
                    if ($day >= $from->toDateString() && $day >= $action['since']) {
                        $counts[$day] = ($counts[$day] ?? 0) + 1;
                    }
                }
            } catch (\Throwable $error) {
                // One count that fails must not break the connection.
                report($error);

                continue;
            }
            ksort($counts);
            foreach ($counts as $day => $count) {
                $days[] = ['date' => $day, 'kind' => $action['kind'], 'source' => $source, 'count' => $count];
            }
            $tools[] = $source;
            // A kind is complete from the day its last source began.
            $kinds[$action['kind']] = max($kinds[$action['kind']] ?? $action['since'], $action['since']);
        }

        return ['on' => $kinds !== [], 'since' => $kinds === [] ? null : min($kinds), 'tools' => $tools, 'kinds' => $kinds, 'days' => $days];
    }

    /** @return array<string, array{kind: string, since: string, dates: Closure}> */
    private function builtIn(): array
    {
        $actions = [];
        try {
            $first = $this->first(DB::table('vela_form_submissions')->min('created_at'), DB::table('vela_page_blocks')->where('type', 'contact_form')->min('created_at'));
            if ($first !== null) {
                $actions['enquiry contact-form'] = ['kind' => 'enquiry', 'since' => $first,
                    'dates' => fn ($from) => DB::table('vela_form_submissions')->where('created_at', '>=', $from)->pluck('created_at')];
            }
            // The store package keeps its orders here; only paid ones that were not given back count.
            if (Schema::hasTable('vela_store_orders') && Schema::hasTable('vela_store_products')) {
                $first = $this->first(DB::table('vela_store_orders')->min('created_at'), DB::table('vela_store_products')->min('created_at'));
                if ($first !== null) {
                    $actions['order store'] = ['kind' => 'order', 'since' => $first,
                        'dates' => fn ($from) => DB::table('vela_store_orders')->whereNull('deleted_at')->whereNotIn('status', ['cancelled', 'refunded'])->where('paid_at', '>=', $from)->pluck('paid_at')];
                }
            }
        } catch (\Throwable $error) {
            report($error);
        }

        return $actions;
    }

    private function first(?string ...$moments): ?string
    {
        $moments = array_filter($moments);

        return $moments === [] ? null : CarbonImmutable::parse(min($moments))->utc()->toDateString();
    }
}
