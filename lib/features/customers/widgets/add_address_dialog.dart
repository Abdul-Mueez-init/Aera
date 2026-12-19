import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import '../../../core/network/api_response.dart';
import '../../../core/theme/aera_colors.dart';
import '../../../core/theme/aera_radii.dart';
import '../../../core/theme/aera_typography.dart';
import '../../../core/widgets/aera_text_field.dart';
import '../data/customers_repository.dart';
import '../providers/customers_provider.dart';

/// Asks for a street address and saves it on [customerId] through
/// [CustomersRepository.addServiceAddress].
///
/// On success it refreshes [customerDetailProvider] for that customer and
/// pops with the saved [ServiceAddress]. On failure it stays open and says
/// what went wrong in plain words. Cancel pops with `null`.
///
/// Show it with `barrierDismissible: false`: a tap outside must not close
/// the dialog while a save is in flight.
class AddAddressDialog extends ConsumerStatefulWidget {
  const AddAddressDialog({super.key, required this.customerId});

  final String customerId;

  @override
  ConsumerState<AddAddressDialog> createState() => _AddAddressDialogState();
}

class _AddAddressDialogState extends ConsumerState<AddAddressDialog> {
  static const _defaultLabel = 'Home';

  final _labelController = TextEditingController(text: _defaultLabel);
  final _streetController = TextEditingController();
  final _cityController = TextEditingController();
  final _countryController = TextEditingController(text: 'US');
  bool _saving = false;
  String? _error;

  @override
  void dispose() {
    _labelController.dispose();
    _streetController.dispose();
    _cityController.dispose();
    _countryController.dispose();
    super.dispose();
  }

  Future<void> _save() async {
    final street = _streetController.text.trim();
    final city = _cityController.text.trim();
    final typedCountry = _countryController.text.trim().toUpperCase();
    final country = typedCountry.isEmpty ? 'US' : typedCountry;
    final label = _labelController.text.trim();

    if (street.isEmpty || city.isEmpty) {
      setState(() => _error = 'Please enter the street address and the city.');
      return;
    }
    if (country.length != 2) {
      setState(() => _error = 'Country should be 2 letters, like US.');
      return;
    }

    setState(() {
      _saving = true;
      _error = null;
    });
    try {
      final address = await ref
          .read(customersRepositoryProvider)
          .addServiceAddress(
            widget.customerId,
            CreateAddressInput(
              label: label.isEmpty ? _defaultLabel : label,
              line1: street,
              city: city,
              countryCode: country,
            ),
          );
      ref.invalidate(customerDetailProvider(widget.customerId));
      if (mounted) Navigator.of(context).pop(address);
    } on ApiException catch (e) {
      if (mounted) {
        setState(() {
          _saving = false;
          _error = e.message;
        });
      }
    } catch (_) {
      if (mounted) {
        setState(() {
          _saving = false;
          _error =
              'We could not save the address. Check your connection and '
              'try again.';
        });
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    return PopScope(
      canPop: !_saving,
      child: AlertDialog(
        backgroundColor: AeraColors.surface,
        shape: RoundedRectangleBorder(borderRadius: AeraRadii.borderLg),
        title: Text(
          'Add an address',
          style: AeraTypography.h3.copyWith(fontSize: 17),
        ),
        content: SingleChildScrollView(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                'Your technician needs an address to know where to go.',
                style: AeraTypography.bodySm,
              ),
              const SizedBox(height: 12),
              AeraTextField(
                label: 'Street address',
                hintText: '123 Main St',
                controller: _streetController,
              ),
              const SizedBox(height: 12),
              AeraTextField(
                label: 'City',
                hintText: 'Austin',
                controller: _cityController,
              ),
              const SizedBox(height: 12),
              AeraTextField(
                label: 'Name for this place (like Home or Office)',
                controller: _labelController,
              ),
              const SizedBox(height: 12),
              AeraTextField(
                label: 'Country (2 letters, like US)',
                controller: _countryController,
              ),
              if (_error != null) ...[
                const SizedBox(height: 12),
                Text(
                  _error!,
                  style: AeraTypography.bodySm.copyWith(
                    color: AeraColors.danger,
                  ),
                ),
              ],
            ],
          ),
        ),
        actions: [
          TextButton(
            onPressed: _saving ? null : () => Navigator.of(context).pop(),
            child: Text(
              'Cancel',
              style: AeraTypography.bodyMedium.copyWith(
                color: AeraColors.inkSoft,
              ),
            ),
          ),
          TextButton(
            onPressed: _saving ? null : _save,
            child: Text(
              _saving ? 'Saving...' : 'Save address',
              style: AeraTypography.bodyMedium.copyWith(
                color: AeraColors.accent,
                fontWeight: FontWeight.w700,
              ),
            ),
          ),
        ],
      ),
    );
  }
}
