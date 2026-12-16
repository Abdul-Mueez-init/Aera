import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import '../../core/theme/aera_colors.dart';
import '../../core/theme/aera_spacing.dart';
import '../../core/theme/aera_typography.dart';
import '../../core/widgets/aera_app_bar.dart';
import '../../core/widgets/aera_button.dart';
import '../../core/widgets/aera_card.dart';
import '../../core/widgets/aera_text_field.dart';
import '../auth/providers/auth_provider.dart';
import '../settings/providers/company_provider.dart';
import 'data/pricebook_repository.dart';
import 'providers/pricebook_provider.dart';

const _loadError =
    "We couldn't load your pricebook. Check your connection and try again.";

/// Lists the company's prices. Only the OWNER gets edit controls; the server
/// enforces the same rule on every change.
class PricebookScreen extends ConsumerWidget {
  const PricebookScreen({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final canEdit = ref.watch(currentRoleProvider) == 'OWNER';
    final itemsAsync = ref.watch(pricebookProvider);
    final hasItems = itemsAsync.valueOrNull?.isNotEmpty ?? false;

    return Scaffold(
      backgroundColor: AeraColors.canvas,
      appBar: const AeraAppBar(title: 'Pricebook'),
      floatingActionButton: canEdit && hasItems
          ? FloatingActionButton.extended(
              onPressed: () => _openEditor(context),
              icon: const Icon(Icons.add),
              label: const Text('Add item'),
            )
          : null,
      body: SafeArea(
        child: itemsAsync.when(
          loading: () => const Center(child: CircularProgressIndicator()),
          error: (_, _) =>
              _LoadError(onRetry: () => ref.invalidate(pricebookProvider)),
          data: (items) => RefreshIndicator(
            onRefresh: () async {
              try {
                await ref.refresh(pricebookProvider.future);
              } catch (_) {
                // The screen itself shows the error and a Retry button.
              }
            },
            child: ListView(
              physics: const AlwaysScrollableScrollPhysics(),
              // Extra room so the Add button never covers the last row.
              padding: const EdgeInsets.fromLTRB(
                AeraSpacing.s4,
                AeraSpacing.s3,
                AeraSpacing.s4,
                AeraSpacing.s16 + AeraSpacing.s8,
              ),
              children: items.isEmpty
                  ? [_EmptyState(canEdit: canEdit)]
                  : _rows(context, items, canEdit),
            ),
          ),
        ),
      ),
    );
  }

  /// Active items under their category, in the order the server sent them,
  /// then everything that is turned off.
  List<Widget> _rows(
    BuildContext context,
    List<PricebookItem> items,
    bool canEdit,
  ) {
    final groups = <String, List<PricebookItem>>{};
    for (final item in items.where((i) => i.isActive)) {
      groups.putIfAbsent(item.category ?? 'Other', () => []).add(item);
    }
    final off = items.where((i) => !i.isActive).toList();

    Widget header(String title) => Padding(
      padding: const EdgeInsets.only(
        top: AeraSpacing.s3,
        bottom: AeraSpacing.s2,
      ),
      child: Text(title.toUpperCase(), style: AeraTypography.labelUpper),
    );

    Widget row(PricebookItem item) => Padding(
      padding: const EdgeInsets.only(bottom: AeraSpacing.s2),
      child: AeraCard(
        onTap: canEdit ? () => _openEditor(context, item: item) : null,
        padding: const EdgeInsets.all(AeraSpacing.s3),
        child: Row(
          children: [
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(item.name, style: AeraTypography.bodyMedium),
                  if (item.description != null)
                    Text(item.description!, style: AeraTypography.bodySm),
                ],
              ),
            ),
            const SizedBox(width: AeraSpacing.s3),
            Text(
              formatPrice(item.unitPriceMinor, item.currency),
              style: AeraTypography.bodyMedium.copyWith(
                fontWeight: FontWeight.w700,
              ),
            ),
            if (canEdit) ...[
              const SizedBox(width: AeraSpacing.s2),
              const Icon(Icons.edit_outlined, size: 18),
            ],
          ],
        ),
      ),
    );

    return [
      if (!canEdit)
        Text('Only the owner can change prices.', style: AeraTypography.bodySm),
      for (final group in groups.entries) ...[
        header(group.key),
        ...group.value.map(row),
      ],
      if (off.isNotEmpty) ...[header('Turned off'), ...off.map(row)],
    ];
  }
}

void _openEditor(BuildContext context, {PricebookItem? item}) {
  showModalBottomSheet<void>(
    context: context,
    isScrollControlled: true,
    useSafeArea: true,
    backgroundColor: AeraColors.canvas,
    builder: (_) => _ItemEditor(item: item),
  );
}

class _LoadError extends StatelessWidget {
  const _LoadError({required this.onRetry});

  final VoidCallback onRetry;

  @override
  Widget build(BuildContext context) {
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(AeraSpacing.s6),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            const Text(_loadError, textAlign: TextAlign.center),
            const SizedBox(height: AeraSpacing.s4),
            FilledButton(onPressed: onRetry, child: const Text('Retry')),
          ],
        ),
      ),
    );
  }
}

class _EmptyState extends ConsumerWidget {
  const _EmptyState({required this.canEdit});

  final bool canEdit;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final currency = ref
        .watch(companyDetailsProvider)
        .valueOrNull
        ?.defaultCurrency;
    final reason = currency == null || currency == 'USD'
        ? 'Your pricebook is empty.'
        : 'We only have starter prices in US dollars. Your company uses '
              '$currency, so your pricebook starts empty.';
    final next = canEdit
        ? 'Add the services you sell and your prices.'
        : 'Ask the owner to add prices.';

    return Padding(
      padding: const EdgeInsets.symmetric(vertical: AeraSpacing.s10),
      child: Column(
        children: [
          Text('$reason $next', textAlign: TextAlign.center),
          if (canEdit) ...[
            const SizedBox(height: AeraSpacing.s4),
            AeraButton(
              text: 'Add item',
              isFullWidth: false,
              onPressed: () => _openEditor(context),
            ),
          ],
        ],
      ),
    );
  }
}

/// Add or edit one item. OWNER only.
class _ItemEditor extends ConsumerStatefulWidget {
  const _ItemEditor({this.item});

  final PricebookItem? item;

  @override
  ConsumerState<_ItemEditor> createState() => _ItemEditorState();
}

class _ItemEditorState extends ConsumerState<_ItemEditor> {
  late final _name = TextEditingController(text: widget.item?.name);
  late final _price = TextEditingController(
    text: widget.item == null
        ? ''
        : formatMinorAmount(widget.item!.unitPriceMinor),
  );
  late final _category = TextEditingController(text: widget.item?.category);
  late final _description = TextEditingController(
    text: widget.item?.description,
  );
  bool _saving = false;
  String? _error;

  @override
  void dispose() {
    _name.dispose();
    _price.dispose();
    _category.dispose();
    _description.dispose();
    super.dispose();
  }

  String? _optional(TextEditingController controller) {
    final text = controller.text.trim();
    return text.isEmpty ? null : text;
  }

  void _save() {
    final name = _name.text.trim();
    final price = parsePriceToMinor(_price.text);
    final category = _optional(_category);
    final description = _optional(_description);

    final problem = name.isEmpty
        ? 'Enter a name.'
        : name.length > 120
        ? 'Keep the name under 120 characters.'
        : price == null
        ? 'Enter a price like 125 or 125.50, up to 1,000,000.'
        : (category?.length ?? 0) > 60
        ? 'Keep the category under 60 characters.'
        : (description?.length ?? 0) > 1000
        ? 'Keep the description under 1,000 characters.'
        : null;
    if (problem != null) {
      setState(() => _error = problem);
      return;
    }

    final repo = ref.read(pricebookRepositoryProvider);
    final item = widget.item;
    _send(
      () => item == null
          ? repo.createItem(
              name: name,
              unitPriceMinor: price!,
              category: category,
              description: description,
            )
          : repo.updateItem(
              item.id,
              name: name,
              unitPriceMinor: price!,
              category: category,
              description: description,
            ),
    );
  }

  Future<void> _send(Future<void> Function() change) async {
    setState(() {
      _saving = true;
      _error = null;
    });
    // Taken before the wait: the list must refresh even if the sheet is
    // swiped away while saving.
    final container = ProviderScope.containerOf(context);
    try {
      await change();
      container.invalidate(pricebookProvider);
      if (!mounted) return;
      Navigator.of(context).pop();
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _saving = false;
        _error = "We couldn't save that. Check your connection and try again.";
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final item = widget.item;
    final currency =
        item?.currency ??
        ref.watch(companyDetailsProvider).valueOrNull?.defaultCurrency;

    return SingleChildScrollView(
      padding: EdgeInsets.fromLTRB(
        AeraSpacing.s4,
        AeraSpacing.s5,
        AeraSpacing.s4,
        AeraSpacing.s5 + MediaQuery.viewInsetsOf(context).bottom,
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Text(
            item == null ? 'Add item' : 'Edit item',
            style: AeraTypography.h3,
          ),
          const SizedBox(height: AeraSpacing.s4),
          AeraTextField(label: 'Name', controller: _name),
          const SizedBox(height: AeraSpacing.s3),
          AeraTextField(
            label: currency == null ? 'Price' : 'Price ($currency)',
            hintText: '0.00',
            controller: _price,
            keyboardType: const TextInputType.numberWithOptions(decimal: true),
          ),
          const SizedBox(height: AeraSpacing.s3),
          AeraTextField(label: 'Category (optional)', controller: _category),
          const SizedBox(height: AeraSpacing.s3),
          AeraTextField(
            label: 'Description (optional)',
            controller: _description,
            maxLines: 3,
          ),
          if (_error != null) ...[
            const SizedBox(height: AeraSpacing.s3),
            Text(
              _error!,
              style: AeraTypography.bodySm.copyWith(color: AeraColors.danger),
            ),
          ],
          const SizedBox(height: AeraSpacing.s4),
          AeraButton(
            text: 'Save',
            isLoading: _saving,
            onPressed: _saving ? null : _save,
          ),
          if (item != null) ...[
            const SizedBox(height: AeraSpacing.s2),
            AeraButton(
              text: item.isActive ? 'Turn off item' : 'Turn on item',
              variant: AeraButtonVariant.outline,
              onPressed: _saving
                  ? null
                  : () => _send(
                      () => ref
                          .read(pricebookRepositoryProvider)
                          .setActive(item.id, !item.isActive),
                    ),
            ),
            const SizedBox(height: AeraSpacing.s2),
            Text(
              item.isActive
                  ? 'Turned-off items are not offered on new quotes. '
                        'Other edits above are not saved.'
                  : 'This item will be offered on new quotes again. '
                        'Other edits above are not saved.',
              style: AeraTypography.bodySm,
            ),
          ],
        ],
      ),
    );
  }
}

/// Lets the user choose one active item. Returns null if they close it.
Future<PricebookItem?> showPricebookPicker(BuildContext context) {
  return showModalBottomSheet<PricebookItem>(
    context: context,
    isScrollControlled: true,
    useSafeArea: true,
    backgroundColor: AeraColors.canvas,
    builder: (_) => const _PricebookPicker(),
  );
}

class _PricebookPicker extends ConsumerStatefulWidget {
  const _PricebookPicker();

  @override
  ConsumerState<_PricebookPicker> createState() => _PricebookPickerState();
}

class _PricebookPickerState extends ConsumerState<_PricebookPicker> {
  String _search = '';

  @override
  Widget build(BuildContext context) {
    final itemsAsync = ref.watch(pricebookProvider);

    return Padding(
      padding: EdgeInsets.only(bottom: MediaQuery.viewInsetsOf(context).bottom),
      child: FractionallySizedBox(
        heightFactor: 0.8,
        child: itemsAsync.when(
          loading: () => const Center(child: CircularProgressIndicator()),
          error: (_, _) =>
              _LoadError(onRetry: () => ref.invalidate(pricebookProvider)),
          data: (items) {
            final active = items.where((i) => i.isActive).toList();
            final query = _search.trim().toLowerCase();
            final shown = active
                .where(
                  (i) =>
                      i.name.toLowerCase().contains(query) ||
                      (i.category?.toLowerCase().contains(query) ?? false),
                )
                .toList();
            return Column(
              children: [
                Padding(
                  padding: const EdgeInsets.all(AeraSpacing.s4),
                  child: AeraTextField(
                    label: 'Search pricebook',
                    onChanged: (value) => setState(() => _search = value),
                  ),
                ),
                Expanded(
                  child: shown.isEmpty
                      ? Center(
                          child: Text(
                            active.isEmpty
                                ? 'Your pricebook has no items to add. '
                                      'You can still type the line yourself.'
                                : 'No items match your search.',
                            textAlign: TextAlign.center,
                          ),
                        )
                      : ListView.builder(
                          itemCount: shown.length,
                          itemBuilder: (context, index) {
                            final item = shown[index];
                            return ListTile(
                              title: Text(item.name),
                              trailing: Text(
                                formatPrice(item.unitPriceMinor, item.currency),
                              ),
                              onTap: () => Navigator.of(context).pop(item),
                            );
                          },
                        ),
                ),
              ],
            );
          },
        ),
      ),
    );
  }
}
