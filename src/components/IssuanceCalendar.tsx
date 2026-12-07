import React, { useState, useEffect } from 'react';
import { collection, onSnapshot, query, where, orderBy, doc, increment, runTransaction } from 'firebase/firestore';
import { db, handleFirestoreError, OperationType, formatFirebaseTimestamp } from '../lib/firebase';
import { Transaction, Material, Building } from '../types';
import { 
  format, 
  startOfMonth, 
  endOfMonth, 
  startOfWeek, 
  endOfWeek, 
  eachDayOfInterval, 
  isSameMonth, 
  isSameDay, 
  addMonths, 
  subMonths,
  isToday
} from 'date-fns';
import { ChevronLeft, ChevronRight, Calendar as CalendarIcon, Package, Building2, Clock, X, Pencil, Trash2, Save, AlertTriangle } from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import { useAuth } from '../contexts/AuthContext';

export default function IssuanceCalendar() {
  const { user: currentUser, profile: currentProfile } = useAuth();
  const isAdmin = currentProfile?.role === 'admin';
  const [currentMonth, setCurrentMonth] = useState(new Date());
  const [transactions, setTransactions] = useState<Transaction[]>([]);
  const [materials, setMaterials] = useState<Material[]>([]);
  const [buildings, setBuildings] = useState<Building[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedDate, setSelectedDate] = useState<Date | null>(null);

  const [editingTx, setEditingTx] = useState<{ tx: Transaction; unit?: string } | null>(null);
  const [editForm, setEditForm] = useState({
    building: '',
    quantity: 1,
    unitPrice: 0,
    date: '',
    note: '',
    adjustStock: true
  });
  const [deletingTx, setDeletingTx] = useState<{ tx: Transaction; unit?: string } | null>(null);
  const [deleteAdjustStock, setDeleteAdjustStock] = useState(true);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    const assignedBuildings = currentProfile?.assignedBuildings || [];

    let tQuery;
    if (isAdmin) {
      tQuery = query(
        collection(db, 'transactions'),
        where('type', '==', 'out'),
        orderBy('timestamp', 'desc')
      );
    } else if (assignedBuildings.length > 0) {
      tQuery = query(
        collection(db, 'transactions'),
        where('type', '==', 'out'),
        where('building', 'in', assignedBuildings.slice(0, 10)),
        orderBy('timestamp', 'desc')
      );
    }

    const unsubscribeT = tQuery ? onSnapshot(tQuery, 
      (snapshot) => {
        const tData = snapshot.docs.map(doc => {
          const data = doc.data();
          return { 
            id: doc.id, 
            ...data,
            timestamp: formatFirebaseTimestamp(data.timestamp)
          } as Transaction;
        });
        setTransactions(tData);
        setLoading(false);
      },
      (error) => handleFirestoreError(error, OperationType.LIST, 'transactions')
    ) : (() => {
      setTransactions([]);
      setLoading(false);
      return () => {};
    })();

    const unsubscribeM = onSnapshot(collection(db, 'materials'), 
      (snapshot) => {
        const mData = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() } as Material));
        setMaterials(mData);
      }
    );

    const unsubscribeB = onSnapshot(query(collection(db, 'buildings'), orderBy('name', 'asc')),
      (snapshot) => {
        setBuildings(snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() } as Building)));
      }
    );

    return () => {
      unsubscribeT();
      unsubscribeM();
      unsubscribeB();
    };
  }, [currentProfile, isAdmin]);

  const monthStart = startOfMonth(currentMonth);
  const monthEnd = endOfMonth(monthStart);
  const startDate = startOfWeek(monthStart);
  const endDate = endOfWeek(monthEnd);

  const calendarDays = eachDayOfInterval({
    start: startDate,
    end: endDate,
  });

  const getTransactionsForDay = (day: Date) => {
    return transactions.filter(t => isSameDay(new Date(t.timestamp), day));
  };

  const getUnitPrice = (t: Transaction) => {
    const material = materials.find(m => m.id === t.materialId);
    return Number(t.unitPrice) || Number(material?.unitPrice) || 0;
  };

  const toLocalDateInput = (timestamp: string) => {
    const d = new Date(timestamp);
    if (isNaN(d.getTime())) return '';
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };

  const openEditModal = (tx: Transaction, unit?: string) => {
    setEditingTx({ tx, unit });
    setEditForm({
      building: tx.building || 'General Inventory',
      quantity: Number(tx.quantity) || 1,
      unitPrice: getUnitPrice(tx),
      date: toLocalDateInput(tx.timestamp),
      note: tx.note || '',
      adjustStock: true
    });
    setActionError(null);
  };

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingTx || !isAdmin) return;
    if (editForm.quantity <= 0) {
      setActionError('Quantity must be greater than 0.');
      return;
    }

    setIsSubmitting(true);
    setActionError(null);

    try {
      const { tx } = editingTx;
      await runTransaction(db, async (transaction) => {
        const userProfileRef = doc(db, 'userProfiles', currentUser?.uid || 'unknown');
        const transRef = doc(db, 'transactions', tx.id);
        const hasMaterial = Boolean(tx.materialId && tx.materialId !== 'unknown');
        const materialRef = hasMaterial ? doc(db, 'materials', tx.materialId) : null;

        // 1. ALL READS FIRST
        const [transSnap, materialSnap] = await Promise.all([
          transaction.get(transRef),
          materialRef ? transaction.get(materialRef) : Promise.resolve(null),
          transaction.get(userProfileRef)
        ]);

        if (!transSnap.exists()) {
          throw new Error('This issuance entry no longer exists.');
        }

        const oldData = transSnap.data();
        const oldQty = Number(oldData.quantity) || 0;
        const newQty = Number(editForm.quantity);
        const newPrice = Number(editForm.unitPrice) || 0;
        // For stock-out: increasing issued quantity deducts more from stock; decreasing returns stock
        const stockDelta = oldQty - newQty;

        const originalDateStr = toLocalDateInput(tx.timestamp);
        const dateChanged = Boolean(editForm.date && editForm.date !== originalDateStr);
        const updatePayload: Record<string, any> = {
          building: editForm.building.trim() || 'General Inventory',
          quantity: newQty,
          unitPrice: newPrice,
          totalAmount: newQty * newPrice,
          note: editForm.note.trim()
        };

        if (dateChanged && editForm.date) {
          updatePayload.timestamp = new Date(`${editForm.date}T12:00:00`).toISOString();
        }

        // 2. ALL WRITES AFTER READS
        transaction.update(transRef, updatePayload);

        if (editForm.adjustStock && materialRef && materialSnap && materialSnap.exists() && stockDelta !== 0) {
          transaction.update(materialRef, {
            currentStock: increment(stockDelta)
          });
        }
      });

      setEditingTx(null);
    } catch (error: any) {
      console.error('Error updating issuance:', error);
      setActionError(error?.message || 'Failed to update issuance. Please try again.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deletingTx || !isAdmin) return;
    setIsSubmitting(true);
    setActionError(null);

    try {
      const { tx } = deletingTx;
      await runTransaction(db, async (transaction) => {
        const userProfileRef = doc(db, 'userProfiles', currentUser?.uid || 'unknown');
        const transRef = doc(db, 'transactions', tx.id);
        const hasMaterial = Boolean(tx.materialId && tx.materialId !== 'unknown');
        const materialRef = hasMaterial ? doc(db, 'materials', tx.materialId) : null;

        // 1. ALL READS FIRST
        const [transSnap, materialSnap] = await Promise.all([
          transaction.get(transRef),
          materialRef ? transaction.get(materialRef) : Promise.resolve(null),
          transaction.get(userProfileRef)
        ]);

        const qtyToReturn = transSnap.exists() ? (Number(transSnap.data().quantity) || 0) : 0;

        // 2. ALL WRITES AFTER READS
        if (transSnap.exists()) {
          transaction.delete(transRef);
        }

        if (deleteAdjustStock && materialRef && materialSnap && materialSnap.exists() && qtyToReturn !== 0) {
          transaction.update(materialRef, {
            currentStock: increment(qtyToReturn)
          });
        }
      });

      setDeletingTx(null);
    } catch (error: any) {
      console.error('Error deleting issuance:', error);
      setActionError(error?.message || 'Failed to delete issuance. Please try again.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const nextMonth = () => setCurrentMonth(addMonths(currentMonth, 1));
  const prevMonth = () => setCurrentMonth(subMonths(currentMonth, 1));

  if (loading) {
    return <div className="flex items-center justify-center h-64 text-gray-400 font-bold uppercase tracking-widest text-xs">Loading calendar...</div>;
  }

  const selectedDayTransactions = selectedDate ? getTransactionsForDay(selectedDate) : [];

  return (
    <div className="space-y-8">
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-6">
        <div>
          <h2 className="text-3xl font-black text-gray-900 tracking-tight uppercase leading-none">Issuance Calendar</h2>
          <p className="text-sm text-gray-500 font-bold mt-2 flex items-center gap-2 opacity-60">
            <CalendarIcon className="w-4 h-4" />
            Track material distribution by date
          </p>
        </div>
        
        <div className="flex items-center gap-4 bg-white p-2 rounded-[2rem] border border-gray-100 shadow-xl shadow-gray-200/50 ring-1 ring-black/5">
          <button 
            onClick={prevMonth}
            className="p-3 hover:bg-gray-50 rounded-2xl text-gray-400 hover:text-gray-900 transition-all"
          >
            <ChevronLeft className="w-5 h-5" />
          </button>
          <div className="px-4 min-w-[160px] text-center">
            <h3 className="text-sm font-black text-gray-900 uppercase tracking-widest">
              {format(currentMonth, 'MMMM yyyy')}
            </h3>
          </div>
          <button 
            onClick={nextMonth}
            className="p-3 hover:bg-gray-50 rounded-2xl text-gray-400 hover:text-gray-900 transition-all"
          >
            <ChevronRight className="w-5 h-5" />
          </button>
        </div>
      </div>

      <div className="bg-white rounded-[3rem] border border-gray-100 shadow-2xl shadow-gray-200/40 ring-1 ring-black/5 overflow-hidden">
        {/* Calendar Header */}
        <div className="grid grid-cols-7 border-b border-gray-100 bg-gray-50/50">
          {['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map(day => (
            <div key={day} className="py-6 text-center text-[10px] font-black text-gray-400 uppercase tracking-[0.2em]">
              {day}
            </div>
          ))}
        </div>

        {/* Calendar Grid */}
        <div className="grid grid-cols-7">
          {calendarDays.map((day, idx) => {
            const dayTransactions = getTransactionsForDay(day);
            const totalValue = dayTransactions.reduce((acc, t) => {
              return acc + (t.quantity * getUnitPrice(t));
            }, 0);

            return (
              <motion.div
                key={day.toString()}
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                transition={{ delay: idx * 0.01 }}
                onClick={() => dayTransactions.length > 0 && setSelectedDate(day)}
                className={`min-h-[140px] p-4 border-r border-b border-gray-50 transition-all cursor-default relative group ${
                  !isSameMonth(day, monthStart) ? 'bg-gray-50/30' : 'bg-white'
                } ${dayTransactions.length > 0 ? 'hover:bg-blue-50/50 cursor-pointer' : ''}`}
              >
                <div className="flex justify-between items-start mb-2">
                  <span className={`text-sm font-black tracking-tighter ${
                    isToday(day) 
                      ? 'bg-blue-600 text-white w-8 h-8 flex items-center justify-center rounded-xl shadow-lg shadow-blue-200' 
                      : !isSameMonth(day, monthStart) ? 'text-gray-300' : 'text-gray-400'
                  }`}>
                    {format(day, 'd')}
                  </span>
                  {dayTransactions.length > 0 && (
                    <span className="text-[10px] font-black text-blue-600 bg-blue-50 px-2 py-0.5 rounded-lg group-hover:scale-110 transition-transform">
                      {dayTransactions.length} items
                    </span>
                  )}
                </div>

                <div className="space-y-1 mt-4">
                  {dayTransactions.slice(0, 2).map((t) => (
                    <div key={t.id} className="text-[9px] font-bold text-gray-500 truncate bg-white/80 p-1 rounded-lg border border-gray-100 shadow-sm">
                      {t.materialName || 'Material'} ({t.quantity})
                    </div>
                  ))}
                  {dayTransactions.length > 2 && (
                    <div className="text-[9px] font-black text-gray-400 pl-1">
                      + {dayTransactions.length - 2} more
                    </div>
                  )}
                </div>

                {totalValue > 0 && (
                  <div className="absolute bottom-4 left-4 right-4">
                    <div className="text-[10px] font-black text-gray-900 tracking-tight">
                      ₹{totalValue.toLocaleString(undefined, { maximumFractionDigits: 0 })}
                    </div>
                  </div>
                )}
              </motion.div>
            );
          })}
        </div>
      </div>

      {/* Daily Issuance Details Modal */}
      <AnimatePresence>
        {selectedDate && (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-6">
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setSelectedDate(null)}
              className="absolute inset-0 bg-gray-900/60 backdrop-blur-xl"
            />
            <motion.div
              initial={{ opacity: 0, scale: 0.9, y: 40 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.9, y: 40 }}
              className="relative bg-white w-full max-w-2xl rounded-[2.5rem] shadow-[0_32px_64px_-16px_rgba(0,0,0,0.3)] overflow-hidden"
            >
              <div className="p-10 border-b border-gray-100 flex items-center justify-between bg-gray-900 text-white">
                <div>
                  <h2 className="text-3xl font-black uppercase tracking-tight leading-none">
                    {format(selectedDate, 'MMMM d, yyyy')}
                  </h2>
                  <p className="text-gray-400 text-[10px] font-black mt-2 tracking-widest uppercase">Issuance Details</p>
                </div>
                <button 
                  onClick={() => setSelectedDate(null)}
                  className="p-3 hover:bg-white/10 rounded-2xl transition-all"
                >
                  <X className="w-6 h-6" />
                </button>
              </div>

              <div className="p-8 sm:p-10 max-h-[60vh] overflow-y-auto space-y-4">
                {selectedDayTransactions.length === 0 ? (
                  <div className="py-12 text-center text-gray-400 font-bold text-sm uppercase tracking-widest">
                    No issuances recorded for this date
                  </div>
                ) : (
                  selectedDayTransactions.map((t) => {
                    const material = materials.find(m => m.id === t.materialId);
                    const total = t.quantity * getUnitPrice(t);
                    
                    return (
                      <div key={t.id} className="group p-6 bg-gray-50 rounded-[2rem] flex flex-col sm:flex-row sm:items-center justify-between gap-4 hover:bg-blue-50 transition-all duration-300">
                        <div className="flex items-center gap-5 min-w-0">
                          <div className="p-4 bg-white text-gray-900 rounded-2xl shadow-sm border border-gray-100 group-hover:scale-110 transition-transform shrink-0">
                            <Package className="w-6 h-6" />
                          </div>
                          <div className="flex flex-col gap-1 min-w-0">
                            <h4 className="text-lg font-black text-gray-900 tracking-tight truncate">{t.materialName || 'Material'}</h4>
                            <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                              <span className="text-[10px] font-black text-gray-400 uppercase tracking-widest flex items-center gap-1">
                                <Building2 className="w-3 h-3" />
                                {t.building || 'General Inventory'}
                              </span>
                              <span className="text-[10px] font-black text-gray-400 uppercase tracking-widest flex items-center gap-1">
                                <Clock className="w-3 h-3" />
                                {format(new Date(t.timestamp), 'p')}
                              </span>
                            </div>
                            {t.note && (
                              <p className="text-xs font-medium text-gray-500 truncate mt-0.5">{t.note}</p>
                            )}
                          </div>
                        </div>

                        <div className="flex items-center justify-between sm:justify-end gap-4 shrink-0">
                          <div className="text-left sm:text-right">
                            <div className="text-2xl font-black text-gray-900 tracking-tighter">
                              {t.quantity} <span className="text-xs text-gray-400 uppercase tracking-widest">{material?.unit}</span>
                            </div>
                            <div className="text-[10px] font-bold text-gray-400 mt-1">
                              Total: ₹{total.toLocaleString()}
                            </div>
                          </div>

                          {isAdmin && (
                            <div className="flex items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() => openEditModal(t, material?.unit)}
                                className="p-2.5 bg-white text-blue-600 hover:bg-blue-100 rounded-xl shadow-sm transition-colors"
                                title="Edit Issuance"
                              >
                                <Pencil className="w-4 h-4" />
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  setActionError(null);
                                  setDeleteAdjustStock(true);
                                  setDeletingTx({ tx: t, unit: material?.unit });
                                }}
                                className="p-2.5 bg-white text-red-600 hover:bg-red-100 rounded-xl shadow-sm transition-colors"
                                title="Delete Issuance"
                              >
                                <Trash2 className="w-4 h-4" />
                              </button>
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })
                )}
              </div>

              <div className="p-10 bg-gray-50 border-t border-gray-100 flex items-center justify-between">
                <span className="text-xs font-black text-gray-500 uppercase tracking-[0.2em]">Daily Total Value</span>
                <span className="text-4xl font-black text-gray-900 tracking-tighter">
                  ₹{selectedDayTransactions.reduce((acc, t) => {
                    return acc + (t.quantity * getUnitPrice(t));
                  }, 0).toLocaleString()}
                </span>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {/* Edit Issuance Modal */}
      <AnimatePresence>
        {editingTx && (
          <div className="fixed inset-0 z-[110] flex items-center justify-center p-6">
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => !isSubmitting && setEditingTx(null)}
              className="absolute inset-0 bg-gray-900/60 backdrop-blur-xl"
            />
            <motion.div
              initial={{ y: 40, opacity: 0, scale: 0.95 }}
              animate={{ y: 0, opacity: 1, scale: 1 }}
              exit={{ y: 40, opacity: 0, scale: 0.95 }}
              className="bg-white rounded-[2.5rem] p-8 sm:p-10 max-w-md w-full shadow-[0_32px_64px_-16px_rgba(0,0,0,0.3)] relative border border-gray-100 max-h-[90vh] overflow-y-auto"
            >
              <button
                type="button"
                disabled={isSubmitting}
                onClick={() => setEditingTx(null)}
                className="absolute right-8 top-8 p-3 hover:bg-gray-100 rounded-2xl text-gray-400 transition-all"
              >
                <X className="w-5 h-5" />
              </button>

              <div className="mb-8 pr-10">
                <h3 className="text-2xl font-black text-gray-900 uppercase tracking-tight leading-none">
                  Edit Issuance
                </h3>
                <p className="text-xs font-bold text-blue-600 mt-2 uppercase tracking-widest">
                  {editingTx.tx.materialName || 'Material'}
                </p>
              </div>

              <form onSubmit={handleSaveEdit} className="space-y-5">
                <div className="space-y-2">
                  <label className="block text-[10px] font-black text-gray-400 uppercase tracking-widest px-1">
                    Building
                  </label>
                  <select
                    required
                    className="w-full px-5 py-3.5 bg-gray-50 border-none rounded-2xl font-bold text-gray-900 focus:ring-2 focus:ring-blue-500 outline-none shadow-inner appearance-none cursor-pointer"
                    value={editForm.building}
                    onChange={(e) => setEditForm(prev => ({ ...prev, building: e.target.value }))}
                  >
                    <option value="General Inventory">General Inventory</option>
                    {buildings.map(b => (
                      <option key={b.id} value={b.name}>{b.name}</option>
                    ))}
                    {editForm.building &&
                      editForm.building !== 'General Inventory' &&
                      !buildings.some(b => b.name === editForm.building) && (
                        <option value={editForm.building}>{editForm.building}</option>
                      )}
                  </select>
                </div>

                <div className="grid grid-cols-2 gap-4">
                  <div className="space-y-2">
                    <label className="block text-[10px] font-black text-gray-400 uppercase tracking-widest px-1">
                      Quantity {editingTx.unit ? `(${editingTx.unit})` : ''}
                    </label>
                    <input
                      required
                      type="number"
                      min="1"
                      step="any"
                      className="w-full px-5 py-3.5 bg-gray-50 border-none rounded-2xl font-bold text-gray-900 focus:ring-2 focus:ring-blue-500 outline-none shadow-inner"
                      value={editForm.quantity}
                      onChange={(e) => setEditForm(prev => ({ ...prev, quantity: parseFloat(e.target.value) || 0 }))}
                    />
                  </div>
                  <div className="space-y-2">
                    <label className="block text-[10px] font-black text-gray-400 uppercase tracking-widest px-1">
                      Unit Price (₹)
                    </label>
                    <input
                      required
                      type="number"
                      min="0"
                      step="0.01"
                      className="w-full px-5 py-3.5 bg-gray-50 border-none rounded-2xl font-bold text-gray-900 focus:ring-2 focus:ring-blue-500 outline-none shadow-inner"
                      value={editForm.unitPrice}
                      onChange={(e) => setEditForm(prev => ({ ...prev, unitPrice: parseFloat(e.target.value) || 0 }))}
                    />
                  </div>
                </div>

                <div className="space-y-2">
                  <label className="block text-[10px] font-black text-gray-400 uppercase tracking-widest px-1">
                    Issuance Date
                  </label>
                  <input
                    required
                    type="date"
                    className="w-full px-5 py-3.5 bg-gray-50 border-none rounded-2xl font-bold text-gray-900 focus:ring-2 focus:ring-blue-500 outline-none shadow-inner cursor-pointer"
                    value={editForm.date}
                    onChange={(e) => setEditForm(prev => ({ ...prev, date: e.target.value }))}
                  />
                </div>

                <div className="space-y-2">
                  <label className="block text-[10px] font-black text-gray-400 uppercase tracking-widest px-1">
                    Reference / Note
                  </label>
                  <input
                    type="text"
                    className="w-full px-5 py-3.5 bg-gray-50 border-none rounded-2xl font-bold text-gray-900 focus:ring-2 focus:ring-blue-500 outline-none shadow-inner"
                    placeholder="Optional note..."
                    value={editForm.note}
                    onChange={(e) => setEditForm(prev => ({ ...prev, note: e.target.value }))}
                  />
                </div>

                <div className="p-4 bg-blue-50/70 rounded-2xl border border-blue-100 space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="text-[10px] font-black text-blue-600 uppercase tracking-widest">Updated Value</span>
                    <span className="text-lg font-black text-blue-700">
                      ₹{((Number(editForm.quantity) || 0) * (Number(editForm.unitPrice) || 0)).toLocaleString()}
                    </span>
                  </div>

                  {editingTx.tx.materialId && editingTx.tx.materialId !== 'unknown' && (
                    <label className="flex items-start gap-3 cursor-pointer pt-2 border-t border-blue-100">
                      <input
                        type="checkbox"
                        className="mt-0.5 rounded border-blue-300 text-blue-600 focus:ring-blue-500"
                        checked={editForm.adjustStock}
                        onChange={(e) => setEditForm(prev => ({ ...prev, adjustStock: e.target.checked }))}
                      />
                      <span className="text-xs font-bold text-gray-700 leading-snug">
                        Also adjust current inventory stock
                        {(() => {
                          const stockDelta = (Number(editingTx.tx.quantity) || 0) - (Number(editForm.quantity) || 0);
                          if (stockDelta === 0) return ' (no change)';
                          return ` (${stockDelta > 0 ? '+' : ''}${stockDelta} ${editingTx.unit || 'units'})`;
                        })()}
                      </span>
                    </label>
                  )}
                </div>

                {actionError && (
                  <p className="text-xs font-bold text-red-600 bg-red-50 p-3 rounded-xl border border-red-100">
                    {actionError}
                  </p>
                )}

                <div className="pt-2 flex gap-3">
                  <button
                    type="button"
                    disabled={isSubmitting}
                    onClick={() => setEditingTx(null)}
                    className="flex-1 py-4 bg-gray-100 text-gray-600 rounded-2xl font-black text-xs uppercase tracking-widest hover:bg-gray-200 transition-all"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={isSubmitting}
                    className="flex-1 py-4 bg-gray-900 text-white rounded-2xl font-black text-xs uppercase tracking-widest hover:bg-gray-800 transition-all shadow-xl shadow-gray-200 flex items-center justify-center gap-2 disabled:opacity-50"
                  >
                    <Save className="w-4 h-4" />
                    {isSubmitting ? 'Saving...' : 'Save Changes'}
                  </button>
                </div>
              </form>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {/* Delete Issuance Confirmation Modal */}
      <AnimatePresence>
        {deletingTx && (
          <div className="fixed inset-0 z-[110] flex items-center justify-center p-6">
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => !isSubmitting && setDeletingTx(null)}
              className="absolute inset-0 bg-gray-900/60 backdrop-blur-xl"
            />
            <motion.div
              initial={{ y: 40, opacity: 0, scale: 0.95 }}
              animate={{ y: 0, opacity: 1, scale: 1 }}
              exit={{ y: 40, opacity: 0, scale: 0.95 }}
              className="bg-white rounded-[2.5rem] p-8 sm:p-10 max-w-md w-full shadow-[0_32px_64px_-16px_rgba(0,0,0,0.3)] relative border border-gray-100"
            >
              <div className="w-14 h-14 bg-red-50 text-red-600 rounded-2xl flex items-center justify-center mb-6">
                <AlertTriangle className="w-7 h-7" />
              </div>

              <h3 className="text-2xl font-black text-gray-900 uppercase tracking-tight leading-none">
                Delete Issuance
              </h3>
              <p className="text-sm font-medium text-gray-500 mt-3 leading-relaxed">
                Remove {deletingTx.tx.quantity.toLocaleString()} {deletingTx.unit || 'units'} of {deletingTx.tx.materialName || 'Material'} issued to {deletingTx.tx.building || 'General Inventory'}?
              </p>

              {deletingTx.tx.materialId && deletingTx.tx.materialId !== 'unknown' && (
                <label className="mt-6 flex items-start gap-3 p-4 bg-gray-50 rounded-2xl border border-gray-100 cursor-pointer">
                  <input
                    type="checkbox"
                    className="mt-0.5 rounded border-gray-300 text-red-600 focus:ring-red-500"
                    checked={deleteAdjustStock}
                    onChange={(e) => setDeleteAdjustStock(e.target.checked)}
                  />
                  <span className="text-xs font-bold text-gray-700 leading-snug">
                    Also return {deletingTx.tx.quantity.toLocaleString()} {deletingTx.unit || 'units'} back to current inventory stock
                  </span>
                </label>
              )}

              {actionError && (
                <p className="mt-4 text-xs font-bold text-red-600 bg-red-50 p-3 rounded-xl border border-red-100">
                  {actionError}
                </p>
              )}

              <div className="mt-8 flex gap-3">
                <button
                  type="button"
                  disabled={isSubmitting}
                  onClick={() => setDeletingTx(null)}
                  className="flex-1 py-4 bg-gray-100 text-gray-600 rounded-2xl font-black text-xs uppercase tracking-widest hover:bg-gray-200 transition-all"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={isSubmitting}
                  onClick={handleConfirmDelete}
                  className="flex-1 py-4 bg-red-600 text-white rounded-2xl font-black text-xs uppercase tracking-widest hover:bg-red-700 transition-all shadow-xl shadow-red-200 flex items-center justify-center gap-2 disabled:opacity-50"
                >
                  <Trash2 className="w-4 h-4" />
                  {isSubmitting ? 'Deleting...' : 'Delete'}
                </button>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>
    </div>
  );
}
